# Sample & Demo Test Documents (External Corpus)

Document binaries in this directory (`*.docx`, `*.odt`, `*.pdf`, `*.pptx`, `*.odp`, `*.oxps`, `*.pages`, `*.key`) are **not committed to Git**.
They are materialized on demand from the SHA-256-verified external corpus release (`corpus-v1`) via:

```bash
pnpm corpus:fetch:fixtures
```

See `tools/validation/corpus/fixtures-manifest.json` for the complete manifest and checksums, and `tools/validation/corpus/external-dissertations.json` for the 100-dissertation external parity corpus (`pnpm corpus:fetch`).
