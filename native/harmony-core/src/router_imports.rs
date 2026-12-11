use super::{array_param, owned_object, string_param, MethodError, MAX_DOCUMENTS, MAX_ENTRIES};
use serde_json::{json, Map, Value};

enum ScanError {
    Unsupported,
    Limit,
}

#[derive(Clone)]
struct Cursor<'a> {
    text: &'a str,
    byte: usize,
    offset: usize,
    line: usize,
    previous_cr: bool,
}

fn line_break(ch: char) -> bool {
    matches!(ch, '\r' | '\n' | '\u{2028}' | '\u{2029}')
}

fn whitespace(ch: char) -> bool {
    line_break(ch)
        || matches!(
            ch,
            '\t' | '\u{000b}' | '\u{000c}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
}

fn identifier_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || matches!(ch, '_' | '$')
}

fn identifier_part(ch: char) -> bool {
    identifier_start(ch) || ch.is_ascii_digit()
}

impl<'a> Cursor<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            byte: 0,
            offset: 0,
            line: 1,
            previous_cr: false,
        }
    }

    fn rest(&self) -> &'a str {
        &self.text[self.byte..]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn advance(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.byte += ch.len_utf8();
        // VS Code and the TypeScript parser expose UTF-16 offsets, not UTF-8 bytes.
        self.offset += ch.len_utf16();
        if line_break(ch) && !(ch == '\n' && self.previous_cr) {
            self.line += 1;
        }
        self.previous_cr = ch == '\r';
        Some(ch)
    }

    fn take(&mut self, ch: char) -> bool {
        if self.peek() == Some(ch) {
            self.advance();
            true
        } else {
            false
        }
    }

    fn keyword(&self, keyword: &str) -> bool {
        self.rest().strip_prefix(keyword).is_some_and(|rest| {
            rest.chars().next().is_none_or(|ch| {
                !identifier_part(ch) && ch.is_ascii() && ch != '\\' || whitespace(ch)
            })
        })
    }

    fn expect_keyword(&mut self, keyword: &str) -> Result<(), ScanError> {
        if !self.keyword(keyword) {
            return Err(ScanError::Unsupported);
        }
        for _ in keyword.chars() {
            self.advance();
        }
        Ok(())
    }

    fn trivia(&mut self) -> Result<bool, ScanError> {
        let start_line = self.line;
        loop {
            if self.peek().is_some_and(whitespace) {
                self.advance();
            } else if self.rest().starts_with("//") {
                while self.peek().is_some_and(|ch| !line_break(ch)) {
                    self.advance();
                }
            } else if self.rest().starts_with("/*") {
                self.advance();
                self.advance();
                loop {
                    if self.rest().starts_with("*/") {
                        self.advance();
                        self.advance();
                        break;
                    }
                    if self.advance().is_none() {
                        return Err(ScanError::Unsupported);
                    }
                }
            } else {
                return Ok(start_line != self.line);
            }
        }
    }

    fn identifier(&mut self) -> Result<&'a str, ScanError> {
        if !self.peek().is_some_and(identifier_start) {
            return Err(ScanError::Unsupported);
        }
        let start = self.byte;
        while self.peek().is_some_and(identifier_part) {
            self.advance();
        }
        if self
            .peek()
            .is_some_and(|ch| ch == '\\' || (!ch.is_ascii() && !whitespace(ch)))
        {
            return Err(ScanError::Unsupported);
        }
        Ok(&self.text[start..self.byte])
    }

    fn binding(&mut self) -> Result<(), ScanError> {
        let name = self.identifier()?;
        // Contextual names such as `type` remain legal bindings; keyword recovery
        // belongs to the TypeScript fallback rather than this strict prefix grammar.
        if matches!(
            name,
            "break"
                | "case"
                | "catch"
                | "class"
                | "const"
                | "continue"
                | "debugger"
                | "default"
                | "delete"
                | "do"
                | "else"
                | "enum"
                | "export"
                | "extends"
                | "false"
                | "finally"
                | "for"
                | "function"
                | "if"
                | "import"
                | "in"
                | "instanceof"
                | "new"
                | "null"
                | "return"
                | "super"
                | "switch"
                | "this"
                | "throw"
                | "true"
                | "try"
                | "typeof"
                | "var"
                | "void"
                | "while"
                | "with"
        ) {
            return Err(ScanError::Unsupported);
        }
        Ok(())
    }

    fn named_or_namespace(&mut self) -> Result<(), ScanError> {
        if self.take('*') {
            self.trivia()?;
            self.expect_keyword("as")?;
            self.trivia()?;
            return self.binding();
        }
        if !self.take('{') {
            return Err(ScanError::Unsupported);
        }
        self.trivia()?;
        while !self.take('}') {
            let first = self.identifier()?;
            self.trivia()?;
            if first == "type" && !self.keyword("as") && !matches!(self.peek(), Some(',' | '}')) {
                self.identifier()?;
                self.trivia()?;
            }
            if self.keyword("as") {
                self.expect_keyword("as")?;
                self.trivia()?;
                self.binding()?;
                self.trivia()?;
            }
            if self.take('}') {
                return Ok(());
            }
            if !self.take(',') {
                return Err(ScanError::Unsupported);
            }
            self.trivia()?;
        }
        Ok(())
    }

    fn clause(&mut self) -> Result<(), ScanError> {
        if matches!(self.peek(), Some('{' | '*')) {
            self.named_or_namespace()?;
        } else {
            self.binding()?;
            self.trivia()?;
            if self.take(',') {
                self.trivia()?;
                self.named_or_namespace()?;
            }
        }
        self.trivia()?;
        self.expect_keyword("from")?;
        self.trivia()?;
        Ok(())
    }

    fn module_literal(&mut self) -> Result<(&'a str, usize, usize), ScanError> {
        let quote = self.peek().ok_or(ScanError::Unsupported)?;
        if !matches!(quote, '\'' | '"') {
            return Err(ScanError::Unsupported);
        }
        let offset = self.offset;
        let line = self.line;
        self.advance();
        let start = self.byte;
        loop {
            match self.peek() {
                Some(ch) if ch == quote => {
                    let module = &self.text[start..self.byte];
                    self.advance();
                    return Ok((module, line, offset));
                }
                None | Some('\\' | '\r' | '\n' | '\u{2028}' | '\u{2029}') => {
                    return Err(ScanError::Unsupported);
                }
                _ => {
                    self.advance();
                }
            }
        }
    }

    fn import(&mut self) -> Result<(&'a str, usize, usize), ScanError> {
        self.expect_keyword("import")?;
        self.trivia()?;
        if !matches!(self.peek(), Some('\'' | '"')) {
            if self.keyword("type") {
                let before_type = self.clone();
                self.expect_keyword("type")?;
                self.trivia()?;
                // `import type from 'x'` binds a value named type; other forms
                // use type as the modifier preceding the ordinary import clause.
                if self.keyword("from") {
                    *self = before_type;
                }
            }
            self.clause()?;
        }
        let literal = self.module_literal()?;
        let newline = self.trivia()?;
        if self.take(';') {
            self.trivia()?;
        } else if self.peek().is_some() && !newline {
            return Err(ScanError::Unsupported);
        }
        if self.keyword("with") || self.keyword("assert") {
            return Err(ScanError::Unsupported);
        }
        Ok(literal)
    }
}

fn scan(content: &str) -> Result<Vec<Value>, ScanError> {
    let mut cursor = Cursor::new(content);
    let mut occurrences = Vec::new();
    cursor.trivia()?;
    while cursor.keyword("import") {
        let (module, line, offset) = cursor.import()?;
        if module == "@ohos.router" {
            if occurrences.len() == MAX_ENTRIES {
                return Err(ScanError::Limit);
            }
            occurrences.push(json!({ "line": line, "offset": offset }));
        }
    }
    // The remaining ArkTS body is deliberately not parsed. Without a raw import
    // substring it can only spell another import keyword through a Unicode
    // escape (`\u0069mport`, `\u{69}mport`), which TypeScript still parses as a
    // declaration; other escapes cannot occur in identifiers or split tokens.
    // Uncertain bodies and recovered syntax are delegated whole to the AST.
    if cursor.rest().contains("import") || cursor.rest().contains("\\u") {
        return Err(ScanError::Unsupported);
    }
    Ok(occurrences)
}

pub(super) fn analyze_documents(params: &Map<String, Value>) -> Result<Value, MethodError> {
    let documents = array_param(params, "documents")?;
    if documents.len() > MAX_DOCUMENTS {
        return Err(MethodError::limit());
    }
    let mut results = Vec::with_capacity(documents.len());
    let mut count = 0;
    for document in documents {
        let document = document
            .as_object()
            .ok_or_else(MethodError::invalid_params)?;
        let id = string_param(document, "id")?;
        let content = string_param(document, "content")?;
        match scan(content) {
            Ok(occurrences) => {
                count += occurrences.len();
                if count > MAX_ENTRIES {
                    return Err(MethodError::limit());
                }
                results.push(owned_object([
                    ("id", id.into()),
                    ("occurrences", Value::Array(occurrences)),
                ]));
            }
            Err(ScanError::Unsupported) => {
                results.push(json!({ "id": id, "occurrences": [], "fallback": true }))
            }
            Err(ScanError::Limit) => return Err(MethodError::limit()),
        }
    }
    Ok(owned_object([("documents", Value::Array(results))]))
}
