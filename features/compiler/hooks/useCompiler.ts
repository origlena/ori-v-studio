'use client';

import { useCallback, useEffect } from 'react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useCompilerStore } from '@/stores/useCompilerStore';
import { useLocalRuntimeStore } from '@/stores/useLocalRuntimeStore';
import { useSimulationStore } from '@/stores/useSimulationStore';
import {
  getSupportedBoardToolchain,
  isTerminalLifecycleState,
  type BuildJobRecord,
  type OptimizationLevel,
} from '../types/compiler.types';
import { downloadFirmwareArtifact } from '../services/compiler-client';
import type { TargetBoard } from '@/types';

export function useCompiler() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const appendConsole = useWorkspaceStore((state) => state.appendConsole);
  const setBottomPanelTab = useWorkspaceStore((state) => state.setBottomPanelTab);
  const selectFileByName = useWorkspaceStore((state) => state.selectFileByName);
  const storageMode = useProjectsStore((state) => state.storageMode);

  const localRuntimeState = useLocalRuntimeStore((state) => state.connectionState);
  const localDetection = useLocalRuntimeStore((state) => state.detection);
  const compileProjectLocally = useLocalRuntimeStore((state) => state.compileProjectLocally);
  const initLocalRuntimeFromDevice = useLocalRuntimeStore((state) => state.initFromDevice);

  const environment = useCompilerStore((state) => state.environment);
  const environmentLoading = useCompilerStore((state) => state.environmentLoading);
  const activeBuild = useCompilerStore((state) => state.activeBuild);
  const inspectedBuild = useCompilerStore((state) => state.inspectedBuild);
  const processorIdByBoard = useCompilerStore((state) => state.processorIdByBoard);
  const clockFrequencyByBoard = useCompilerStore((state) => state.clockFrequencyByBoard);
  const flashSizeByBoard = useCompilerStore((state) => state.flashSizeByBoard);
  const flashModeByBoard = useCompilerStore((state) => state.flashModeByBoard);
  const optimization = useCompilerStore((state) => state.optimization);
  const buildFlags = useCompilerStore((state) => state.buildFlags);
  const verbose = useCompilerStore((state) => state.verbose);
  const errorBanner = useCompilerStore((state) => state.errorBanner);
  const pollingBuildId = useCompilerStore((state) => state.pollingBuildId);
  const streamConnected = useCompilerStore((state) => state.streamConnected);

  const loadEnvironment = useCompilerStore((state) => state.loadEnvironment);
  const setProcessorId = useCompilerStore((state) => state.setProcessorId);
  const setClockFrequency = useCompilerStore((state) => state.setClockFrequency);
  const setFlashSize = useCompilerStore((state) => state.setFlashSize);
  const setFlashMode = useCompilerStore((state) => state.setFlashMode);
  const setOptimization = useCompilerStore((state) => state.setOptimization);
  const toggleBuildFlag = useCompilerStore((state) => state.toggleBuildFlag);
  const setVerbose = useCompilerStore((state) => state.setVerbose);
  const startBuild = useCompilerStore((state) => state.startBuild);
  const recordCompletedBuild = useCompilerStore((state) => state.recordCompletedBuild);
  const cancelActiveBuild = useCompilerStore((state) => state.cancelActiveBuild);
  const inspectBuildRecord = useCompilerStore((state) => state.inspectBuildRecord);
  const clearDiagnostics = useCompilerStore((state) => state.clearDiagnostics);
  const requestEditorJump = useCompilerStore((state) => state.requestEditorJump);

  const isDemoMode = storageMode !== 'firebase';
  const localRuntimeConnected = localRuntimeState === 'connected';

  useEffect(() => {
    initLocalRuntimeFromDevice();
  }, [initLocalRuntimeFromDevice]);

  useEffect(() => {
    if (!environment && !environmentLoading) {
      void loadEnvironment(isDemoMode);
    }
  }, [environment, environmentLoading, loadEnvironment, isDemoMode]);

  const isBuilding =
    Boolean(pollingBuildId) ||
    Boolean(activeBuild && !isTerminalLifecycleState(activeBuild.lifecycleState));

  const currentBoard = activeProject?.board;
  const boardAvailability = environment?.boards.find((b) => b.board === currentBoard) ?? null;
  const boardToolchain = currentBoard ? getSupportedBoardToolchain(currentBoard) : null;
  const currentProcessorId =
    (currentBoard && processorIdByBoard[currentBoard]) ||
    boardToolchain?.defaultProcessorId ||
    undefined;
  const currentClockFrequency =
    (currentBoard && clockFrequencyByBoard[currentBoard]) ||
    boardToolchain?.defaultClockFrequency ||
    undefined;
  const currentFlashSize =
    (currentBoard && flashSizeByBoard[currentBoard]) ||
    boardToolchain?.defaultFlashSize ||
    undefined;
  const currentFlashMode =
    (currentBoard && flashModeByBoard[currentBoard]) ||
    boardToolchain?.defaultFlashMode ||
    undefined;

  const triggerBuild = useCallback(
    async (overrides?: {
      board?: TargetBoard;
      processorId?: string;
      optimization?: OptimizationLevel;
    }) => {
      if (!activeProject) return null;
      const targetBoard = overrides?.board ?? activeProject.board;
      const targetToolchain = getSupportedBoardToolchain(targetBoard);
      const targetProcessor =
        overrides?.processorId ??
        processorIdByBoard[targetBoard] ??
        targetToolchain?.defaultProcessorId;

      const payload = {
        projectId: activeProject.id,
        board: targetBoard,
        processorId: targetProcessor,
        clockFrequency:
          clockFrequencyByBoard[targetBoard] ?? targetToolchain?.defaultClockFrequency,
        flashSize: flashSizeByBoard[targetBoard] ?? targetToolchain?.defaultFlashSize,
        flashMode: targetToolchain?.flashModeOptions
          ? ((flashModeByBoard[targetBoard] ?? targetToolchain.defaultFlashMode) as
              | 'qio'
              | 'dio'
              | undefined)
          : undefined,
        buildFlags,
        mainFile: activeProject.mainFile || activeProject.files[0]?.name,
        files: activeProject.files.map((f) => ({
          path: f.name,
          content: f.content,
        })),
        libraries: activeProject.libraries ?? [],
        optimization: overrides?.optimization ?? optimization,
        verbose,
      };

      setBottomPanelTab('build');

      if (localRuntimeConnected) {
        appendConsole({
          level: 'system',
          source: 'compiler',
          message: `Compiling locally via paired ORI V Local Runtime for ${targetBoard}...`,
        });
        try {
          const { build, primaryHexText } = await compileProjectLocally(payload);
          await recordCompletedBuild(build, isDemoMode);
          if (build.lifecycleState === 'COMPLETED') {
            if (primaryHexText) {
              useSimulationStore
                .getState()
                .loadCompiledHex(primaryHexText, `${build.fqbn} (${build.buildId})`);
            }
            appendConsole({
              level: 'info',
              source: 'compiler',
              message: `Local compilation succeeded in ${(build.durationMs / 1000).toFixed(2)}s (${build.fqbn}).${
                primaryHexText ? ' HEX image loaded into AVR Simulator.' : ''
              }`,
            });
          } else {
            appendConsole({
              level: 'error',
              source: 'compiler',
              message: build.failureReason || 'Local compilation failed.',
            });
            if (build.diagnostics.length > 0) {
              setBottomPanelTab('diagnostics');
            }
          }
          return build;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Local Runtime compilation error.';
          appendConsole({ level: 'error', source: 'compiler', message: msg });
        }
      }

      return startBuild(payload, {
        isDemoMode,
        onLogLine: (level, message) => {
          appendConsole({ level, source: 'compiler', message });
        },
        onComplete: (completed: BuildJobRecord) => {
          if (
            (completed.lifecycleState === 'FAILED' ||
              completed.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED') &&
            completed.diagnostics.length > 0
          ) {
            setBottomPanelTab('diagnostics');
          }
        },
      });
    },
    [
      activeProject,
      processorIdByBoard,
      clockFrequencyByBoard,
      flashSizeByBoard,
      flashModeByBoard,
      buildFlags,
      optimization,
      verbose,
      isDemoMode,
      localRuntimeConnected,
      compileProjectLocally,
      recordCompletedBuild,
      startBuild,
      appendConsole,
      setBottomPanelTab,
    ]
  );

  const handleCancel = useCallback(async () => {
    await cancelActiveBuild(isDemoMode);
  }, [cancelActiveBuild, isDemoMode]);

  const handleDownloadArtifact = useCallback(
    async (build: BuildJobRecord, fileName?: string) => {
      const target =
        (fileName ? build.artifacts.find((a) => a.fileName === fileName) : null) ??
        build.artifacts.find((a) => a.isPrimary) ??
        build.artifacts[0];
      if (!target) return;
      try {
        await downloadFirmwareArtifact(build.buildId, target.fileName, isDemoMode);
        appendConsole({
          level: 'info',
          source: 'compiler',
          message: `Downloaded verified artifact ${target.fileName} (${target.sizeBytes} bytes, sha256:${target.sha256.slice(0, 8)}).`,
        });
      } catch (err) {
        appendConsole({
          level: 'error',
          source: 'compiler',
          message: err instanceof Error ? err.message : 'Firmware download failed.',
        });
      }
    },
    [isDemoMode, appendConsole]
  );

  const jumpToDiagnostic = useCallback(
    (diagnostic: BuildJobRecord['diagnostics'][number]) => {
      selectFileByName(diagnostic.file);
      requestEditorJump(diagnostic);
    },
    [selectFileByName, requestEditorJump]
  );

  return {
    environment,
    environmentLoading,
    localRuntimeConnected,
    localDetection,
    activeBuild,
    inspectedBuild,
    isBuilding,
    streamConnected,
    boardAvailability,
    boardToolchain,
    currentProcessorId,
    currentClockFrequency,
    currentFlashSize,
    currentFlashMode,
    optimization,
    buildFlags,
    verbose,
    errorBanner,
    isDemoMode,
    setProcessorId,
    setClockFrequency,
    setFlashSize,
    setFlashMode,
    setOptimization,
    toggleBuildFlag,
    setVerbose,
    triggerBuild,
    cancelBuild: handleCancel,
    downloadArtifact: handleDownloadArtifact,
    inspectBuildRecord,
    clearDiagnostics,
    jumpToDiagnostic,
  };
}
