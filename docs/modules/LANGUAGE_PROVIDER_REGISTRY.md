# Language Provider Registry & Capability Matrix

**Registry Module:** `server/editor/providers/registry.ts`  
**Capabilities Spec:** `server/editor/language.service.ts`

---

## 1. Truthful Capability Disclosure Policy

Ori V Studio enforces an explicit non-fabrication guarantee: every intelligence response carries `supported: boolean` and `capabilityStatus`:

- `FULL`: Full AST/type-checked or exact parser semantics (e.g., in-process TypeScript Language Service; JSON parser/AST for diagnostics, formatting, and symbols).
- `SYNTAX_ONLY`: Real structural tokenization/parsing without semantic cross-file resolution (e.g., CSS brace/comment/string analyzer & indenter; outline symbol extraction for Python, C/C++, Arduino, Markdown; JSON path hover & format action).
- `LEXICAL_ONLY`: Real keyword tables and open-document identifier tokenization (completions for Arduino, C/C++, Python, HTML, Markdown, YAML, Plain Text).
- `UNSUPPORTED`: Explicitly disabled with reason when no compiler/LSP daemon is attached (no fake compiler errors, no fabricated type hover, no guessed formatter diffs).

---

## 2. Supported Provider Mapping

| Language ID | Extensions | Provider | Comp | Hover | Def | Refs | Symbols | Diag | Format | Actions |
|---|---|---|---|---|---|---|---|---|---|---|
| `typescript`, `tsx`, `javascript`, `jsx` | `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx` | `typescript-language-service` | `FULL` | `FULL` | `FULL` | `FULL` | `FULL` | `FULL` | `FULL` | `FULL` |
| `json` | `.json` | `json-structural-provider` | `SYNTAX_ONLY` | `SYNTAX_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `FULL` | `FULL` | `FULL` | `SYNTAX_ONLY` |
| `css` | `.css` | `css-structural-provider` | `SYNTAX_ONLY` | `SYNTAX_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `SYNTAX_ONLY` | `SYNTAX_ONLY` | `SYNTAX_ONLY` | `UNSUPPORTED` |
| `arduino`, `cpp`, `c` | `.ino`, `.cpp`, `.cc`, `.h`, `.c` | `fallback-lexical-provider` | `LEXICAL_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` | `SYNTAX_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` |
| `python` | `.py` | `fallback-lexical-provider` | `LEXICAL_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` | `SYNTAX_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` |
| `markdown` | `.md`, `.markdown` | `fallback-lexical-provider` | `LEXICAL_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` | `SYNTAX_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` |
| `html`, `yaml`, `plaintext` | `.html`, `.yaml`, `.yml`, `.txt` | `fallback-lexical-provider` | `LEXICAL_ONLY` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` |

*(Arduino/C++ firmware compiler diagnostics run through Phase 09 build endpoints rather than the interactive editor backend.)*

---

## 3. Registering Future Language Servers / Providers

Any future Phase or container worker adapter (e.g., `clangd` or `pyright`) implements `LanguageIntelligenceProvider` (`server/editor/types.ts`) and calls:

```ts
registry.registerProvider(new ClangdLanguageProvider(), {
  overrideExisting: true,
});
```

No route handler or engine service needs modification when swapping or extending providers.
