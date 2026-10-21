# Notes, gotchas, measurements

## Gotchas that cost time

* **Driving frames by hand.** The preview pane is often hidden/throttled. Calling
  `viewer.frame()` yourself does *not* re-render the PassNodes (pre-pass, scene pass, shadows):
  they update once per renderer frame and the frame id only advances in the animation loop. Use:
  ```js
  const r = viewer.renderer;
  const tick = () => { r._nodes.nodeFrame.update(); r.info.frame = r._nodes.nodeFrame.frameId; viewer.frame( performance.now() ); };
  ```
  For GPU timing: `tick(); await r.backend.device.queue.onSubmittedWorkDone();` and take medians.
  Without the nodeFrame update everything measures ~0.4 ms and looks free.
* **WGSL `smoothstep(low, high, x)` needs low < high.** A reversed call (`smoothstep(1.04, 0.94, x)`)
  silently returns 0 on Dawn. Write `smoothstep(lo, hi, x).oneMinus()` instead.
* **Max 8 vertex buffers** per pipeline in WebGPU. Skinned eyes already use 6; extra per-vertex
  data must be interleaved (`InterleavedBufferAttribute`).
* **Shadow pass**: three's shadow override material copies `positionNode` and colour alpha, but not
  `alphaHash` — use `maskShadowNode` for hashed shadow coverage.
* `positionPrevious` (velocity for TRAA) reads the raw `position` attribute, so a custom
  `positionNode` needs a real `position` attribute that is the undeformed point (that's why strand
  positions are the quantised `position`).
* **Dynamic `import()` in the console gives a different module instance** than the app's (Vite
  adds query strings), so its uniforms don't affect the page. Change parameters through the Panel's
  inputs (dispatch `input` events) or `window.eyeParams` / `window.skinParams`.
* Panel has two "Saturation" sliders historically — the post-processing ones are labelled
  "Image saturation" / "Image hue" to avoid the clash with Skin → Saturation.
* The loader overlay sometimes stays visible in screenshots of the throttled pane (its hide is a
  `setTimeout`); wait for `#loader.hide`, then pump frames.
* MetaHuman faces are animated by **morph targets only** (251 on Pia, 242 on Chinese F V1), there
  are no facial bones in these exports. The FBX idle clips are body-only.

## Performance (Pia, 1920×1440, quality High, median GPU frame)

| Shot | No grooms | + bob (LOD) | + bob (all strands) | + brows |
| --- | --- | --- | --- | --- |
| Face | 6.0 ms | 12.0 ms (35.6k strands) | 20.1 ms | +0.0 |
| Upper | 5.5 ms | 6.5 ms (13k) | — | +0.0 |
| Body | 5.7 ms | ≈ +0 (6.8k) | — | +0.0 |

* Cost is overdraw in the pre-pass + lit pass; shadow casting adds ~0.1 ms.
* CPU: hair update < 0.01 ms/frame; eyebrow blendshape update 0.4 ms in frames where weights
  change; loading the bob 0.12 s, brows 0.35 s (triangle binding), shader compile ~0.5 s.
* Memory: ≈ 48 bytes GPU per strand point → bob 91.3 MB, updo 96.5 MB, brows 0.5–0.75 MB.

## Known limitations

* Strands are rigid to the head bone (no simulation / collision); the bob pokes through helmets etc.
* Eyebrow hairs move/rotate with their root triangle but don't bend; extreme expressions can push
  them slightly into the skin. Motion vectors ignore the blendshape motion (slight TRAA smear while
  an expression changes).
* Painted brows in the face textures stay under the strand brows.
* Only one scalp groom + one facial groom per character at a time.

## Open to-dos (proposed, not done)

1. Free the CPU copies of groom geometry after GPU upload (≈ −91 MB JS heap per long groom).
2. Share one `.hair` file cache between the hair and brow layers and only fetch the current
   character's grooms (≈ −50 MB, less download).
3. Drop the strand index buffer (generate quads from `vertexIndex`) — ≈ −45 MB GPU per long groom.
4. Spatial grid for the eyebrow root binding (0.35 s → a few tens of ms).
5. Cheaper close-ups: keep hair out of the pre-pass or render it at reduced resolution.
