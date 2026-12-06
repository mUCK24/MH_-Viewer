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
* **TSL `a.mix( b, t )` is not `mix( a, b, t )`**: the method form treats `a` as the *factor*
  (`mix( b, t, a )`). Use the function form. (`x.smoothstep( lo, hi )` is fine.)
* **Hot reload can leave two copies of a module** (`SkinMaterial.js` and `SkinMaterial.js?t=…`),
  so `window.skinParams` no longer drives the materials and every tweak "does nothing". After
  editing a material module, restart the dev server (or check
  `performance.getEntriesByType( 'resource' )` for duplicate URLs) before judging a change.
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
* **Bone influences**: the viewer skins with every influence in the file, but Pia.glb was exported
  from Blender with the default 4-influence limit (one JOINTS/WEIGHTS set), so that data is gone.
  Re-export with *Include All Bone Influences* (Blender glTF exporter, Data → Armature/Skinning) to
  get the rest. With the limit, Chinese F V1's clothes were off by up to 15 mm in the idle pose.
* MetaHuman faces are animated by **morph targets only** (251 on Pia, 242 on Chinese F V1), there
  are no facial bones in these exports. The FBX idle clips are body-only; the face of
  `MetaHuman Idle` is a separate curve file in `FaceAnimations/` that plays in sync.
* Some Unreal face clips (the MetaHuman idle) store a control pair as **mirrored signed curves**
  (mouthLeft −0.87 while mouthRight is +0.87, eyeBlink −0.33 = eyeWiden 0.33). The viewer clamps
  curve values to 0–1 like RigLogic, or the negative weight pushes the morph the wrong way.

* **Drawing extra things after the post pipeline**: `renderer.render( overlayScene, camera )` with
  `autoClear = false` still wipes the frame while tone mapping or an sRGB output colour space is on,
  because three then renders into its own framebuffer target and copies that over the canvas. Set
  `toneMapping = NoToneMapping` and `outputColorSpace = ColorManagement.workingColorSpace` for the
  call (and give the overlay sRGB colours yourself), as `LightGizmo.render()` does. Works because
  the renderer has no MSAA (`antialias: false`).

## Performance (Pia, 1920×1440, quality High, median GPU frame)

| Shot | No grooms | + bob (LOD) | + bob (all strands) | + brows |
| --- | --- | --- | --- | --- |
| Face | 6.0 ms | 12.0 ms (35.6k strands) | 20.1 ms | +0.0 |
| Upper | 5.5 ms | 6.5 ms (13k) | — | +0.0 |
| Body | 5.7 ms | ≈ +0 (6.8k) | — | +0.0 |

* Cost is overdraw in the pre-pass + lit pass; shadow casting adds ~0.1 ms.
* CPU: hair update < 0.01 ms/frame; eyebrow blendshape update 0.4 ms in frames where weights
  change; loading the bob ~0.17 s, brows ~0.04 s, shader compile ~0.5 s.
* Memory (WebGPU path): 12 bytes GPU per strand point → bob 23.3 MB (was 91.3 MB with per-vertex
  attributes + index), updo ≈ 24.6 MB, brows < 0.2 MB + 0.1 MB deformation texture. No CPU copies
  are kept; only the current character's grooms are downloaded (other files: a 1 KB header read).
* A non-instanced, index-free draw (6 vertices per segment) was tried and doubled the close-up
  cost (vertex shader without vertex reuse) — keep the instanced strip.

## Known limitations

* Strands are rigid to the head bone (no simulation / collision); the bob pokes through helmets etc.
* Eyebrow hairs move/rotate with their root triangle but don't bend; extreme expressions can push
  them slightly into the skin. Motion vectors ignore the blendshape motion (slight TRAA smear while
  an expression changes).
* Painted brows in the face textures stay under the strand brows.
* Only one scalp groom + one facial groom per character at a time.

## Open to-dos

1. Cheaper close-ups: keep hair out of the pre-pass or render it at reduced resolution.
2. Hair simulation / collision.

Done: freeing CPU copies after upload, header-only groom discovery, storage-buffer strand data
(no big index buffer), spatial grid for the eyebrow binding.
