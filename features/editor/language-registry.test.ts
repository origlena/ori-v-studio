import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLanguageId,
  getLanguageConfiguration,
  listAllLanguageConfigurations,
} from '@/server/editor/language.service';
import {
  LanguageProviderRegistry,
  createDefaultLanguageProviderRegistry,
} from '@/server/editor/providers';
import { FallbackLexicalLanguageProvider } from '@/server/editor/providers/fallback.provider';
import type { EditorLanguageId, LanguageIntelligenceProvider } from '@/server/editor/types';

test('Phase 07 Language Detection, Configuration & Pluggable Provider Registry', () => {
  // 1. Extension and filename language detection
  assert.equal(detectLanguageId({ fileName: 'index.ts' }), 'typescript');
  assert.equal(detectLanguageId({ fileName: 'App.tsx' }), 'tsx');
  assert.equal(detectLanguageId({ fileName: 'worker.mjs' }), 'javascript');
  assert.equal(detectLanguageId({ fileName: 'Widget.jsx' }), 'jsx');
  assert.equal(detectLanguageId({ fileName: 'package.json' }), 'json');
  assert.equal(detectLanguageId({ fileName: 'styles.css' }), 'css');
  assert.equal(detectLanguageId({ fileName: 'blink.ino' }), 'arduino');
  assert.equal(detectLanguageId({ fileName: 'sensor.cpp' }), 'cpp');
  assert.equal(detectLanguageId({ fileName: 'driver.h' }), 'c');
  assert.equal(detectLanguageId({ fileName: 'train.py' }), 'python');
  assert.equal(detectLanguageId({ fileName: 'README.md' }), 'markdown');
  assert.equal(detectLanguageId({ fileName: 'notes.unknown' }), 'plaintext');
  assert.equal(
    detectLanguageId({ fileName: 'notes.txt', explicitLanguageId: 'yaml' }),
    'yaml'
  );

  // 2. Language configurations expose editor brackets/indentation/truthful capability matrices
  const tsConfig = getLanguageConfiguration('typescript');
  assert.equal(tsConfig.lineComment, '//');
  assert.equal(tsConfig.capabilities.completion, 'FULL');
  assert.equal(tsConfig.capabilities.diagnostics, 'FULL');
  assert.equal(tsConfig.capabilities.formatting, 'FULL');

  const jsonConfig = getLanguageConfiguration('json');
  assert.equal(jsonConfig.capabilities.diagnostics, 'FULL');
  assert.equal(jsonConfig.capabilities.formatting, 'FULL');
  assert.equal(jsonConfig.capabilities.definition, 'UNSUPPORTED');

  const cssConfig = getLanguageConfiguration('css');
  assert.equal(cssConfig.capabilities.diagnostics, 'SYNTAX_ONLY');
  assert.equal(cssConfig.capabilities.codeActions, 'UNSUPPORTED');

  const inoConfig = getLanguageConfiguration('arduino');
  assert.equal(inoConfig.capabilities.completion, 'LEXICAL_ONLY');
  assert.equal(inoConfig.capabilities.diagnostics, 'UNSUPPORTED');
  assert.equal(inoConfig.capabilities.formatting, 'UNSUPPORTED');

  assert.equal(listAllLanguageConfigurations().length, 14);

  // 3. Default provider registry maps languages accurately
  const registry = createDefaultLanguageProviderRegistry();
  assert.equal(registry.getProviderForLanguage('typescript').id, 'typescript-language-service');
  assert.equal(registry.getProviderForLanguage('tsx').id, 'typescript-language-service');
  assert.equal(registry.getProviderForLanguage('json').id, 'json-structural-provider');
  assert.equal(registry.getProviderForLanguage('css').id, 'css-structural-provider');
  assert.equal(registry.getProviderForLanguage('arduino').id, 'fallback-lexical-provider');
  assert.equal(registry.getProviderForLanguage('python').id, 'fallback-lexical-provider');

  // 4. Custom provider can override a language on an isolated registry instance
  const customRegistry = new LanguageProviderRegistry();
  const baseFallback = new FallbackLexicalLanguageProvider();
  customRegistry.registerProvider(baseFallback, { isFallback: true });

  const customPyProvider: LanguageIntelligenceProvider = {
    id: 'custom-python-test-provider',
    supportedLanguages: ['python'] as readonly EditorLanguageId[],
    supportsLanguage: (lang) => lang === 'python',
    getCapabilities: (lang) => getLanguageConfiguration(lang).capabilities,
    getCompletions: (input) => baseFallback.getCompletions(input),
    getHover: (input) => baseFallback.getHover(input),
    getDefinition: (input) => baseFallback.getDefinition(input),
    getReferences: (input) => baseFallback.getReferences(input),
    getDocumentSymbols: (input) => baseFallback.getDocumentSymbols(input),
    getDiagnostics: (input) => baseFallback.getDiagnostics(input),
    formatDocument: (input) => baseFallback.formatDocument(input),
    getCodeActions: (input) => baseFallback.getCodeActions(input),
  };
  customRegistry.registerProvider(customPyProvider, { overrideExisting: true });
  assert.equal(customRegistry.getProviderForLanguage('python').id, 'custom-python-test-provider');
  assert.ok(
    customRegistry
      .listRegisteredProviders()
      .some((p) => p.id === 'custom-python-test-provider')
  );
});
