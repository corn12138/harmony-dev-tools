import { parentPort } from 'node:worker_threads';
import { analyzeRouterImports } from './analyzer';
parentPort?.on('message', (text: string) => {
  parentPort?.postMessage(analyzeRouterImports(text));
});
