import * as vscode from 'vscode';
import { HarmonyEventBus, eventBus } from './core/eventBus';
import { HarmonyRegistry, registry } from './core/registry';
import { ModuleManager } from './core/module';
import { Logger } from './utils/logger';
import { createPublicAPI, HarmonyDevToolsAPI } from './core/api';
import { COMMANDS, LANGUAGE_ID } from './utils/constants';
import { registerToolPathCacheInvalidation } from './utils/config';
import { getPreferredWorkspaceFolder } from './utils/workspace';
import { ensureWorkspaceTrust } from './utils/workspaceTrust';
import { initializeWifiConnectionStorage } from './device/wifiConnection';
import { initializeAnalysisEngine, disposeAnalysisEngine } from './analysis/engine';
import { disposeResourceIndexer } from './resource/resourceIndexer';

// Module imports — only type references at top level, actual code loaded dynamically
import { ProjectDetectorModule } from './project/projectDetector';

let moduleManager: ModuleManager;

export function activate(context: vscode.ExtensionContext): HarmonyDevToolsAPI {
  const logger = new Logger('HarmonyOS');
  logger.info('HarmonyOS Dev Tools activating...');

  // ---- Initialize microkernel ----
  context.subscriptions.push(eventBus, registry, logger);
  const analysisEngine = initializeAnalysisEngine({
    extensionPath: context.extensionPath,
    canUseNative: () => vscode.workspace.isTrusted
      && vscode.workspace.getConfiguration('harmony').get<string>('analysisEngine', 'typescript') === 'auto',
    log: message => logger.info(message),
  });
  context.subscriptions.push(analysisEngine, { dispose: disposeResourceIndexer });
  context.subscriptions.push(registerToolPathCacheInvalidation());
  initializeWifiConnectionStorage(context.globalState as any);

  const moduleContext = { extensionContext: context, eventBus, registry, logger };
  moduleManager = new ModuleManager(moduleContext);
  context.subscriptions.push(moduleManager);

  // ---- Register core modules ----
  moduleManager.register(new ProjectDetectorModule());

  // Activate project detector immediately (lightweight)
  moduleManager.activate('harmony.projectDetector');

  // ---- Layer 1: Language features — lazy on first .ets file ----
  registerLazyLanguageFeatures(context);

  // ---- Layer 1.5: TreeView & Task Provider ----
  registerTreeViewsAndTasks(context);

  // ---- Layer 1.5: Debug Configuration Provider ----
  registerDebugProvider(context);

  // ---- Layer 1.8: DX Enhancement — real-time diagnostics, quick fix, perf lens ----
  registerDxEnhancements(context);

  // ---- Layer 2: Command-triggered features — dynamic import ----
  registerLazyCommands(context);

  // ---- Real-device onboarding: hdc + HarmonyOS-use + USB watch ----
  registerRealDeviceOnboarding(context, logger);

  // ---- Public API ----
  const api = createPublicAPI(registry, eventBus);
  context.subscriptions.push(api);
  logger.info('HarmonyOS Dev Tools activated');
  return api;
}

export async function deactivate(): Promise<void> {
  try {
    if (moduleManager) {
      await moduleManager.deactivateAll();
    }
  } finally {
    disposeResourceIndexer();
    disposeAnalysisEngine();
  }
}

// ---- Layer 1: Auto-activated language features (on .ets file open) ----

function registerLazyLanguageFeatures(context: vscode.ExtensionContext): void {
  let resourceProvidersPromise:
    | Promise<{
        completion: import('./resource/resourceCompletion').ResourceCompletionProvider;
        definition: import('./resource/resourceDefinition').ResourceDefinitionProvider;
      }>
    | undefined;

  const getResourceProviders = async () => {
    if (!resourceProvidersPromise) {
      resourceProvidersPromise = Promise.all([
        import('./resource/resourceCompletion'),
        import('./resource/resourceDefinition'),
      ]).then(([completionModule, definitionModule]) => ({
        completion: new completionModule.ResourceCompletionProvider(),
        definition: new definitionModule.ResourceDefinitionProvider(),
      }));
    }
    return resourceProvidersPromise;
  };

  // Completion provider — dynamically loads the completion module
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(LANGUAGE_ID, {
      async provideCompletionItems(document, position, token, completionContext) {
        const { provideCompletionItems } = await import('./language/completionProvider');
        return provideCompletionItems(document, position, token, completionContext);
      },
    }, '.', '@', '\'', '"')
  );

  // Hover provider
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(LANGUAGE_ID, {
      async provideHover(document, position, token) {
        const { provideHover } = await import('./language/hoverProvider');
        return provideHover(document, position, token);
      },
    })
  );

  // CodeLens provider
  const codeLensEnabled = vscode.workspace.getConfiguration('harmony').get('enableCodeLens', true);
  if (codeLensEnabled) {
    context.subscriptions.push(
      vscode.languages.registerCodeLensProvider(LANGUAGE_ID, {
        async provideCodeLenses(document, token) {
          const { provideCodeLenses } = await import('./language/codeLensProvider');
          return provideCodeLenses(document, token);
        },
      })
    );
  }

  // Color provider
  context.subscriptions.push(
    vscode.languages.registerColorProvider(LANGUAGE_ID, {
      async provideDocumentColors(document, token) {
        const { provideDocumentColors } = await import('./language/colorProvider');
        return provideDocumentColors(document, token);
      },
      async provideColorPresentations(color, colorContext, token) {
        const { provideColorPresentations } = await import('./language/colorProvider');
        return provideColorPresentations(color, colorContext, token);
      },
    })
  );

  // $r() Resource completion provider
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(LANGUAGE_ID, {
      async provideCompletionItems(document, position) {
        const providers = await getResourceProviders();
        return providers.completion.provideCompletionItems(document, position);
      },
    }, '\'', '"', '.')
  );

  // $r() Definition provider (Ctrl+Click jump to resource)
  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(LANGUAGE_ID, {
      async provideDefinition(document, position) {
        const providers = await getResourceProviders();
        return providers.definition.provideDefinition(document, position);
      },
    })
  );

  // $r() Resource validation diagnostics
  if (vscode.workspace.getConfiguration('harmony').get('enableResourceValidation', true)) {
    import('./resource/resourceDefinition').then(({ ResourceDiagnosticProvider }) => {
      context.subscriptions.push(new ResourceDiagnosticProvider());
    });
  }
}

// ---- Layer 1.5: TreeView panels & Task Provider ----

function registerTreeViewsAndTasks(context: vscode.ExtensionContext): void {
  import('./home/quickActionsTreeView').then(({ QuickActionsTreeProvider }) => {
    const quickActionsProvider = new QuickActionsTreeProvider();
    context.subscriptions.push(quickActionsProvider);
    const treeView = vscode.window.createTreeView('harmony.quickActionsView', {
      treeDataProvider: quickActionsProvider,
      showCollapseAll: false,
    });
    context.subscriptions.push(treeView);
  });

  // Project Files TreeView — uses getCurrentProjectFileIndex(), refreshes on project:indexUpdated
  import('./project/projectFilesTreeView').then(({ ProjectFilesTreeProvider }) => {
    const projectFilesProvider = new ProjectFilesTreeProvider(eventBus);
    context.subscriptions.push(projectFilesProvider);
    vscode.window.createTreeView('harmony.projectView', {
      treeDataProvider: projectFilesProvider,
    });
  });

  import('./resource/resourceTreeView').then(({ ResourceTreeProvider }) => {
    const resourceProvider = new ResourceTreeProvider();
    context.subscriptions.push(resourceProvider);
    const treeView = vscode.window.createTreeView('harmony.resourceView', {
      treeDataProvider: resourceProvider,
    });
    context.subscriptions.push(treeView);
  });

  // Device TreeView — lazy import, register immediately so the panel exists
  let deviceProviderPromise:
    | Promise<import('./device/treeView').DeviceTreeProvider>
    | undefined;
  let trustedFeaturesRegistered = false;

  const ensureDeviceProvider = async () => {
    if (!vscode.workspace.isTrusted) {
      return undefined;
    }

    if (!deviceProviderPromise) {
      deviceProviderPromise = import('./device/treeView').then(({ DeviceTreeProvider }) => {
        const deviceProvider = new DeviceTreeProvider(eventBus);
        context.subscriptions.push(deviceProvider);
        const treeView = vscode.window.createTreeView('harmony.deviceView', {
          treeDataProvider: deviceProvider,
        });
        context.subscriptions.push(treeView);
        return deviceProvider;
      });
    }

    return deviceProviderPromise;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.VIEW_DEVICES, async () => {
      if (!(await ensureWorkspaceTrust(COMMANDS.VIEW_DEVICES))) {
        return;
      }
      const deviceProvider = await ensureDeviceProvider();
      await deviceProvider?.refresh();
    })
  );

  const registerTrustedWorkspaceFeatures = () => {
    if (trustedFeaturesRegistered || !vscode.workspace.isTrusted) {
      return;
    }

    trustedFeaturesRegistered = true;
    void ensureDeviceProvider();

    import('./device/devices').then(({ createDeviceStatusBar }) => {
      createDeviceStatusBar(context);
    });

    import('./build/taskProvider').then(({ HvigorTaskProvider }) => {
      context.subscriptions.push(
        vscode.tasks.registerTaskProvider(HvigorTaskProvider.type, new HvigorTaskProvider())
      );
    });
  };

  registerTrustedWorkspaceFeatures();

  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      registerTrustedWorkspaceFeatures();
    })
  );

  import('./home/controlCenter').then(({ createControlCenterStatusBar }) => {
    createControlCenterStatusBar(context);
  });
}

// ---- Layer 1.5: Debug Provider ----

function registerDebugProvider(context: vscode.ExtensionContext): void {
  import('./debug/debugProvider').then(({ HarmonyDebugConfigProvider, HarmonyDebugAdapterFactory }) => {
    context.subscriptions.push(
      vscode.debug.registerDebugConfigurationProvider(
        HarmonyDebugConfigProvider.type,
        new HarmonyDebugConfigProvider()
      )
    );
    context.subscriptions.push(
      vscode.debug.registerDebugAdapterDescriptorFactory(
        HarmonyDebugConfigProvider.type,
        new HarmonyDebugAdapterFactory()
      )
    );
  });
}

// ---- Layer 1.8: DX Enhancement providers ----

function registerDxEnhancements(context: vscode.ExtensionContext): void {
  const config = vscode.workspace.getConfiguration('harmony');

  // Real-time ArkTS diagnostics (any/unknown, state traps, perf anti-patterns)
  if (config.get('enableDiagnostics', true)) {
    import('./language/diagnosticProvider').then(({ createDiagnosticProvider }) => {
      createDiagnosticProvider(context);
    });

    // Quick Fix code actions for all diagnostic rules (only meaningful with diagnostics)
    import('./language/codeFixProvider').then(({ createCodeFixProvider }) => {
      createCodeFixProvider(context);
    });
  }

  if (config.get('enableProjectConfigDiagnostics', true)) {
    import('./project/projectConfigDiagnostics').then(({ createProjectConfigDiagnosticProvider }) => {
      createProjectConfigDiagnosticProvider(context);
    });
    import('./project/projectConfigCodeActions').then(({ createProjectConfigCodeActions }) => {
      createProjectConfigCodeActions(context);
    });
  }

  // Performance insight CodeLens on build() / ForEach / struct
  if (config.get('enablePerfLens', true)) {
    import('./language/perfLens').then(({ createPerfLensProvider }) => {
      createPerfLensProvider(context);
    });
  }

  // Config file hover documentation (build-profile, module, app, oh-package)
  import('./language/configHoverProvider').then(({ createConfigHoverProvider }) => {
    createConfigHoverProvider(context);
  });

  // OHPM dependency insight (outdated deps, CodeLens on oh-package.json5)
  if (config.get('enableOhpmInsight', true)) {
    import('./project/ohpmInsight').then(({ createOhpmInsightProvider }) => {
      createOhpmInsightProvider(context);
    });
  }
}

// ---- Real-device onboarding ----

function registerRealDeviceOnboarding(context: vscode.ExtensionContext, logger: Logger): void {
  let instance: Promise<import('./device/hmos/onboarding').RealDeviceOnboarding> | undefined;
  const get = () => (instance ??= import('./device/hmos/onboarding').then(({ RealDeviceOnboarding }) => {
    const onboarding = new RealDeviceOnboarding(context);
    context.subscriptions.push(onboarding);
    return onboarding;
  }));
  const command = (id: string, run: (o: Awaited<ReturnType<typeof get>>, ...args: any[]) => Promise<void>) => {
    context.subscriptions.push(vscode.commands.registerCommand(id, async (...args: any[]) => {
      if (!(await ensureWorkspaceTrust(id))) return;
      await run(await get(), ...args);
    }));
  };
  command(COMMANDS.SETUP_REAL_DEVICE, (o) => o.showSummary());
  command(COMMANDS.DEPLOY_TO_REAL_DEVICE, (o, target?: string) => o.deploy(typeof target === 'string' ? target : undefined));
  // Contributed tools must be registered during activation; the onboarding instance loads on first call.
  void import('./device/hmos/copilotTools').then(({ registerCopilotTools }) => registerCopilotTools(context, get))
    .catch((error) => logger.warn(`Copilot device tools unavailable: ${error}`));

  // Probing runs hdc and may spawn hm-mcp, so the automatic check waits for workspace trust.
  const start = () => void get().then((o) => o.start()).catch((error) => logger.warn(`Real-device onboarding failed: ${error}`));
  if (vscode.workspace.isTrusted) start();
  else context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(start));
}

// ---- Layer 2: Command-triggered features ----

function registerLazyCommands(context: vscode.ExtensionContext): void {
  const lazyCommand = (commandId: string, handler: (...args: any[]) => Promise<unknown>) => {
    context.subscriptions.push(
      vscode.commands.registerCommand(commandId, async (...args: any[]) => {
        if (!(await ensureWorkspaceTrust(commandId))) {
          return undefined;
        }
        return handler(...args);
      })
    );
  };

  lazyCommand(COMMANDS.EXPORT_AI_CONTEXT, async () => {
    const { AiContextGenerator } = await import('./aiHarness/contextGenerator');
    await AiContextGenerator.generateContext();
  });

  lazyCommand(COMMANDS.CLEAN_ENTROPY, async () => {
    const { EntropySweeper } = await import('./resource/entropySweeper');
    await EntropySweeper.sweepEntropy();
  });

  lazyCommand(COMMANDS.CREATE_PROJECT, async () => {
    const { runProjectWizard } = await import('./project/wizard');
    await runProjectWizard();
  });

  lazyCommand(COMMANDS.OPEN_CONTROL_CENTER, async () => {
    const { openControlCenter } = await import('./home/controlCenter');
    await openControlCenter();
  });

  lazyCommand(COMMANDS.BUILD_HAP, async () => {
    const { buildHap } = await import('./build/runner');
    await buildHap();
  });

  lazyCommand(COMMANDS.RUN_ON_DEVICE, async () => {
    const { runOnDevice } = await import('./device/manager');
    await runOnDevice();
  });

  lazyCommand(COMMANDS.CLEAN, async () => {
    const { cleanBuild } = await import('./build/runner');
    await cleanBuild();
  });

  // VIEW_DEVICES is registered in registerTreeViewsAndTasks

  lazyCommand(COMMANDS.SELECT_DEVICE, async () => {
    const { promptAndSelectDevice } = await import('./device/devices');
    await promptAndSelectDevice();
  });

  lazyCommand(COMMANDS.USE_DEVICE, async (commandArg?: unknown) => {
    const [{ selectDeviceById }, { extractDeviceIdFromCommandArg }] = await Promise.all([
      import('./device/devices'),
      import('./device/commandArgs'),
    ]);
    await selectDeviceById(extractDeviceIdFromCommandArg(commandArg));
  });

  lazyCommand(COMMANDS.INSTALL_HAP, async () => {
    const { installHap } = await import('./device/manager');
    await installHap();
  });

  lazyCommand(COMMANDS.VIEW_LOGS, async (commandArg?: unknown) => {
    const { viewLogs } = await import('./device/logViewer');
    await viewLogs(commandArg);
  });

  lazyCommand(COMMANDS.OPEN_WEBVIEW_DEVTOOLS, async (commandArg?: unknown) => {
    const { openWebViewDevTools } = await import('./webview/devtools');
    await openWebViewDevTools(commandArg);
  });

  lazyCommand(COMMANDS.PREVIEW_COMPONENT, async () => {
    const { previewComponent } = await import('./preview/panel');
    await previewComponent();
  });

  lazyCommand(COMMANDS.FORMAT_DOCUMENT, async () => {
    const { formatDocument } = await import('./tools/formatter');
    await formatDocument();
  });

  lazyCommand(COMMANDS.ORGANIZE_IMPORTS, async () => {
    const { organizeImports } = await import('./tools/importOrganizer');
    await organizeImports();
  });

  lazyCommand(COMMANDS.EXTRACT_COMPONENT, async () => {
    const { extractComponent } = await import('./tools/codeActions');
    await extractComponent();
  });

  lazyCommand(COMMANDS.EXTRACT_BUILDER, async () => {
    const { extractBuilder } = await import('./tools/codeActions');
    await extractBuilder();
  });

  lazyCommand(COMMANDS.EXTRACT_STRING, async () => {
    const { extractString } = await import('./tools/codeActions');
    await extractString();
  });

  lazyCommand(COMMANDS.MANAGE_DEPS, async () => {
    const { manageDeps } = await import('./project/deps');
    await manageDeps();
  });

  lazyCommand(COMMANDS.OPEN_DOCS, async () => {
    const { openDocs } = await import('./tools/docsSearch');
    await openDocs();
  });

  lazyCommand(COMMANDS.UI_INSPECTOR, async (commandArg?: unknown) => {
    const [{ openUIInspector }, { extractDeviceIdFromCommandArg }] = await Promise.all([
      import('./debug/inspectorPanel'),
      import('./device/commandArgs'),
    ]);
    await openUIInspector(extractDeviceIdFromCommandArg(commandArg));
  });

  lazyCommand(COMMANDS.BUILD_AND_RUN, async () => {
    const { buildAndRun } = await import('./build/buildAndRun');
    return await buildAndRun({ openInspector: true });
  });

  lazyCommand(COMMANDS.LAUNCH_EMULATOR_AND_RUN, async (commandArg?: unknown) => {
    const [{ launchEmulatorAndRun }, { extractEmulatorNameFromCommandArg }] = await Promise.all([
      import('./device/launchEmulatorAndRun'),
      import('./device/commandArgs'),
    ]);
    return await launchEmulatorAndRun(extractEmulatorNameFromCommandArg(commandArg));
  });

  lazyCommand(COMMANDS.TERMINAL_BUILD_RUN, async () => {
    const { terminalBuildAndRun } = await import('./build/terminalRunner');
    await terminalBuildAndRun();
  });

  lazyCommand(COMMANDS.STOP_APP, async () => {
    const { terminalStopApp } = await import('./build/terminalRunner');
    await terminalStopApp();
  });

  lazyCommand(COMMANDS.DEBUG_APP, async () => {
    const folder = getPreferredWorkspaceFolder();
    const [{ ensureConnectedDevice, getActiveDeviceId }, { buildAndRun }] = await Promise.all([
      import('./device/devices'),
      import('./build/buildAndRun'),
    ]);
    const device = await ensureConnectedDevice({
      preferredId: getActiveDeviceId(),
      placeHolder: 'Select a HarmonyOS device to debug',
    });
    if (!device) {
      return;
    }

    const buildResult = await buildAndRun({
      preferredDeviceId: device.id,
      postLaunchAction: 'none',
    });
    if (!buildResult?.ok) {
      return buildResult;
    }

    await vscode.debug.startDebugging(folder, {
      type: 'harmonyos',
      request: 'launch',
      name: 'Debug HarmonyOS App',
      deviceId: device.id,
    });
  });

  lazyCommand(COMMANDS.CONNECT_WIFI_DEVICE, async (commandArg?: unknown) => {
    const { connectWifiDevice } = await import('./device/wifiConnection');
    if (typeof commandArg === 'string') {
      return connectWifiDevice(commandArg);
    }
    if (commandArg && typeof commandArg === 'object' && 'address' in (commandArg as Record<string, unknown>)) {
      const address = (commandArg as { address?: unknown }).address;
      return connectWifiDevice(typeof address === 'string' ? address : undefined);
    }
    return connectWifiDevice();
  });

  lazyCommand(COMMANDS.MIGRATE_V1_TO_V2, async () => {
    const { migrateV1ToV2 } = await import('./tools/codeActions');
    await migrateV1ToV2();
  });

  lazyCommand(COMMANDS.MIGRATE_BUILD_PROFILE, async (uri?: vscode.Uri) => {
    const { migrateBuildProfile } = await import('./project/buildProfileMigration');
    await migrateBuildProfile(uri);
  });

  lazyCommand(COMMANDS.OPEN_UPGRADE_ADVISOR, async () => {
    const { openUpgradeAdvisor } = await import('./upgrade/panel');
    openUpgradeAdvisor(context);
  });

  lazyCommand(COMMANDS.CHECK_API_COMPAT, async () => {
    const { checkApiCompatibility } = await import('./tools/apiCompatChecker');
    await checkApiCompatibility();
  });

  lazyCommand(COMMANDS.DEVICE_MIRROR, async (commandArg?: unknown) => {
    const [{ openDeviceMirror }, { extractDeviceIdFromCommandArg }] = await Promise.all([
      import('./device/mirrorPanel'),
      import('./device/commandArgs'),
    ]);
    await openDeviceMirror(extractDeviceIdFromCommandArg(commandArg));
  });

  lazyCommand(COMMANDS.LAUNCH_EMULATOR, async (commandArg?: unknown) => {
    const [{ launchEmulator }, { extractEmulatorNameFromCommandArg }] = await Promise.all([
      import('./device/emulatorManager'),
      import('./device/commandArgs'),
    ]);
    await launchEmulator(extractEmulatorNameFromCommandArg(commandArg));
  });

  lazyCommand(COMMANDS.STOP_EMULATOR, async () => {
    const { stopEmulator } = await import('./device/emulatorManager');
    await stopEmulator();
  });

  lazyCommand(COMMANDS.CHECK_ENVIRONMENT, async () => {
    const { checkEnvironment } = await import('./project/checkEnvironment');
    await checkEnvironment();
  });

  lazyCommand(COMMANDS.TAKE_SCREENSHOT, async (commandArg?: unknown) => {
    const { takeDeviceScreenshot } = await import('./device/screenshot');
    await takeDeviceScreenshot(commandArg);
  });
}
