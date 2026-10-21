# CLAUDE.md

MetaHuman character viewer (Vite + three.js r186 WebGPURenderer/TSL) with custom skin, eye and
strand-hair shaders.

Start with `claude/README.md` (setup, layout), then `claude/ARCHITECTURE.md`,
`claude/GROOM_PIPELINE.md` (Unreal/Alembic → `.hair`) and `claude/NOTES.md` (gotchas,
performance numbers, limitations, to-dos).

* Run: `npm install`, `npm run dev`; verify in a WebGPU browser; `npx vite build` must pass.
* When timing or screenshotting in a throttled preview, advance `renderer._nodes.nodeFrame` before
  `viewer.frame()` (see `claude/NOTES.md`), or the render passes don't re-run.
* Match the existing code style (mrdoob/three.js: tabs, `foo( a, b )`, blank line after block `{`).
