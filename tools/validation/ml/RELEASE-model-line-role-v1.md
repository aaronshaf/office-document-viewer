# model-line-role-v1 (Bfinal) — release + live verification evidence

- Release: https://github.com/aaronshaf/office-document-viewer/releases/tag/model-line-role-v1
- Asset `line-role-2026-12-18-e31a023c.json` (464,966 B; `.gz` 124,047 B), sha256
  `e31a023ccce4182c2c62f5cb4a64c6b1935a4c7ab0a240f34be38d5b0eb8a21e`; schemaVersion 2, splitVersion 2, parity max|diff| = 0 over 82,247 rows.
- Runtime feature schema is 3; the model's 68 features all exist by name (extras ignored). `assertUsableLineRoleModel` enforces this.
- Honest numbers (91-doc TEST): model macro-F1 0.594 vs heuristic 0.349; level-agnostic heading F1 0.685 model / 0.691 hybrid /
  0.668 heuristic — NOT significantly better for headings.
- Shipped policy: heading demotion + re-levelling only (never adds headings; outline never skips a level).

## Round-trip a11y bench (12 docs, `ODV_LINE_ROLE_MODEL=... bun tools/validation/src/a11y/runPdfA11yBench.ts`)
| metric | heuristic | model (shipped) |
|---|---|---|
| headingF1 | 0.6957 | 0.6957 |
| headingLevelAcc | 0.3748 | 0.5521 |
| hierarchyValidRate | 1.0000 | 1.0000 |
| listF1 / tableF1 / footnoteF1 / codeF1 | 0.4673 / 0.9089 / 1.0 / 0.9167 | identical |
Promotion of paragraphs to headings (`promote: 'all'|'guarded'`) cut headingF1 to ~0.60 (running page headers, RTL prose) and is OFF.
Caveat: these round-trip docs may overlap the model's training data, so the level-accuracy gain is optimistic.

## Performance (Bun, dev machine; runs in the parse worker, not the main thread)
Model pass costs ≈ the same as inference itself (it re-runs layout): 124 pages 0.77 s, 106 pages 0.44 s, 204 pages 0.85 s, 226 pages 0.95 s.
Main-thread fallback (no Worker support) would block for that long.

## Live (https://aaronshaf.github.io/office-document-viewer/, Pages run for ed66b7b, headless Chromium via Playwright)
- default: `models/line-role.manifest.json` 200, `models/line-role-2026-12-18-e31a023c.json` 200, body sha256 = pointer sha256;
  indicator "Structure: learned model + heuristics" in Pages and Reader mode; tracemonkey 24 reader headings (= heuristic), rfc9457 33 (= heuristic).
- `?lineRoleModel=0`: no model request, no indicator.
- model URLs blocked: manifest request fails, document opens normally, no indicator, heuristic headings.
- `/status?tab=a11y`: badge "Active in: pdf-headings"; live check "this site serves release model-line-role-v1 (sha256 e31a023ccce4…) and it verified";
  with the model URL aborted: "Live check failed … fall back to heuristics only", badge "Not in use".
- Bug found only by live check and fixed in ed66b7b: viewer span ids are page-local, `analyzeDocumentLineRoles` keeps document-wide
  table-id sets → train/serve skew demoted 13/24 tracemonkey headings. Model now scores a hint-free view with page-qualified ids.
- The T3 preview browser was blocked by AppArmor on this host, so the live check used local Playwright against the live URLs.
