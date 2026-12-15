import type { EditorLanguageId, LanguageIntelligenceProvider } from '../types';

/**
 * Pluggable registry mapping EditorLanguageId -> LanguageIntelligenceProvider.
 * Supports overriding providers or registering new language backends without
 * rewriting the completion, diagnostics, formatting, or navigation engines.
 */
export class LanguageProviderRegistry {
  private readonly providers = new Map<string, LanguageIntelligenceProvider>();
  private readonly languageAssignments = new Map<EditorLanguageId, string>();
  private fallbackProviderId: string | null = null;

  registerProvider(
    provider: LanguageIntelligenceProvider,
    options?: { isFallback?: boolean; overrideExisting?: boolean }
  ): void {
    this.providers.set(provider.id, provider);
    if (options?.isFallback) {
      this.fallbackProviderId = provider.id;
    }
    for (const lang of provider.supportedLanguages) {
      if (options?.overrideExisting !== false || !this.languageAssignments.has(lang)) {
        this.languageAssignments.set(lang, provider.id);
      }
    }
  }

  getProviderForLanguage(languageId: EditorLanguageId): LanguageIntelligenceProvider {
    const assignedId = this.languageAssignments.get(languageId);
    if (assignedId) {
      const provider = this.providers.get(assignedId);
      if (provider && provider.supportsLanguage(languageId)) {
        return provider;
      }
    }

    for (const provider of this.providers.values()) {
      if (provider.id !== this.fallbackProviderId && provider.supportsLanguage(languageId)) {
        return provider;
      }
    }

    if (this.fallbackProviderId) {
      const fallback = this.providers.get(this.fallbackProviderId);
      if (fallback) return fallback;
    }

    throw new Error(`No language intelligence provider registered for "${languageId}".`);
  }

  listRegisteredProviders(): Array<{
    id: string;
    supportedLanguages: readonly EditorLanguageId[];
    isFallback: boolean;
  }> {
    return Array.from(this.providers.values()).map((p) => ({
      id: p.id,
      supportedLanguages: p.supportedLanguages,
      isFallback: p.id === this.fallbackProviderId,
    }));
  }
}
