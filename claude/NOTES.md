# Notes, gotchas, measurements

## Gotchas that cost time

* **KTX2 sides must be multiples of 4.** WebGPU rejects a block-compressed texture of any other size
  (`GPUValidationError: … not a multiple of the block size`) and the draws that use it. MHbackup's
  Myles had a 265² cloth roughness map. `encodeKtx2` now scales each side to the nearest multiple of 4,
  and `prepare-pack.mjs check` fails a GLB with such a texture.
* **The machine's commit limit (~50 GB) runs out** with the user's apps open. Unreal and `ktx.exe`
  then fail with "The paging file is too small" or "realloc() failed". Run KTX2 jobs one at a time,
  or stop extra dev servers, before blaming the data.
* **Unreal runs out of memory on a long manifest.** Every BP loads its meshes, grooms and 8K maps, and
  garbage collection doesn't free them all. A first run over MHbackup's 44 BPs died after 26 ("The
  paging file is too small"). `ue_character_manifest.py` writes after every character, so run the
  rest again (`-ManifestChars=…`) in batches of 10–20.

* **Unreal material graphs**: `MaterialEditingLibrary` can't list a material function's inputs and
  doesn't resolve named reroutes, so read graphs from a T3D export instead
  (`scripts/ue_export_t3d.py`) and print the expression trees with
  `node scripts/t3d-graph.cjs <file.t3d> [root] [depth]`. Parameter values of an instance:
  `scripts/ue_dump_material.py`. Check quality
  switches (`Med - PC` / `High` / `Epic`) and static switches in the instance: the eye's fake AO looks
  like part of the base colour but is only wired for Low / Medium. HDR textures (`TC_HDR`) export as
  exr only, and the exporter clamps them to 0–1.
* **Driving frames by hand.** The preview pane is often hidden/throttled. Calling
  `viewer.frame()` yourself does *not* re-render the PassNodes (pre-pass, scene pass, shadows):
  they update once per renderer frame and the frame id only advances in the animation loop. Use:
  ```js
  const r = viewer.renderer;
  const tick = () => { r._nodes.nodeFrame.update(); r.info.frame = r._nodes.nodeFrame.frameId; viewer.frame( performance.now() ); };
  ```
  For GPU timing: `tick(); await r.backend.device.queue.onSubmittedWorkDone();` and take medians.
  Without the nodeFrame update everything measures ~0.4 ms and looks free.
* **sharp resizes premultiplied by alpha.** A packed map whose alpha is data (MetaHuman SRMF: A = fuzz
  mask, 0 on the lips and lid areas) loses its RGB wherever alpha is 0, and turns blocky where it is
  small, even with `.removeAlpha()` on the same pipeline (it runs after the resize). Decode to raw RGB
  first, then resize (`prepare-maps.mjs convert` does). Every SRM map built before this fix had G = R = 0
  there: mirror-glossy lips and wet patches under the eyes at any Roughness setting.
* **WGSL `smoothstep(low, high, x)` needs low < high.** A reversed call (`smoothstep(1.04, 0.94, x)`)
  silently returns 0 on Dawn. Write `smoothstep(lo, hi, x).oneMinus()` instead.
* **TSL `a.mix( b, t )` is not `mix( a, b, t )`**: the method form treats `a` as the *factor*
  (`mix( b, t, a )`). Use the function form. (`x.smoothstep( lo, hi )` is fine.)
* **Hot reload can leave two copies of a module** (`SkinMaterial.js` and `SkinMaterial.js?t=…`),
  so `window.skinParams` no longer drives the materials and every tweak "does nothing". After
  editing a material module, restart the dev server (or check
  `performance.getEntriesByType( 'resource' )` for duplicate URLs) before judging a change.
* **TSL branches**: a node first used inside one branch of `select()` / `If` gets its variable there and reads 0
  elsewhere (it drew a black ring around the pupil). Use it before the branch (`node.toVar()`), or go without one.
* **MRT blending** is set on the pass, not on a material's `mrtNode`: three blends only `output` by default, so a transparent
  material overwrote `diffuseColor` and `sss`. PostFX gives both `MaterialBlending`.
* **Shadow noise**: three's PCF filter turns its five taps by a noise that is fixed to the screen, which TRAA can't
  average: a dotted pattern in wide penumbras. `ShadowFilter.js` moves the noise every frame (not for point lights).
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
  are no facial bones in these exports. The idle clips are body-only; the face of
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

* **Very low-coverage stochastic surfaces + TRAA break under motion**: beards / brows at a few %
  coverage were dithered for TRAA; still they looked fine, but any camera or face motion turned
  them into grainy smears (the image lived only in the history). Facial strands are now blended,
  with a dithered pre-pass-only stand-in for AO (ARCHITECTURE > Strand hair). To test motion in the
  throttled preview: stop the loop (`renderer.setAnimationLoop( null )`), then per step move the
  camera, advance `nodeFrame.frameId` and call `viewer.frame( t )` with your own `t`; compare a
  still converged frame with one reached by ~30 frames of 0.5° orbit steps.

## Performance (Pia, 1920×1440, quality High, median GPU frame)

| Shot | No grooms | + bob (LOD) | + bob (all strands) | + brows |
| --- | --- | --- | --- | --- |
| Face | 6.0 ms | 12.0 ms (35.6k strands) | 20.1 ms | +0.0 |
| Upper | 5.5 ms | 6.5 ms (13k) | — | +0.0 |
| Body | 5.7 ms | ≈ +0 (6.8k) | — | +0.0 |

* Cost is overdraw in the pre-pass + lit pass; shadow casting adds ~0.1 ms.
* Eyes (1280×960 canvas, quality Ultra, frame + GPU median, old shader → new): eye close-up Realestate 11.8 → 11.6 ms, Kioko
  9.9 → 10.0, Formal OW F3 10.0 → 9.9; face view Realestate 10.9 → 10.5: no measurable cost. CPU 0.09 ms a frame. Loading: 67–76 ms
  for the eyeballs, 5–7 ms for the tear line; whole repeat loads unchanged (2.4–2.7 s, with the settling frames).
* CPU: hair update < 0.01 ms/frame; eyebrow blendshape update 0.4 ms in frames where weights
  change; loading the bob ~0.17 s, brows ~0.04 s, shader compile ~0.5 s.
* Memory (WebGPU path): 12 bytes GPU per strand point → bob 23.3 MB (was 91.3 MB with per-vertex
  attributes + index), updo ≈ 24.6 MB, brows < 0.2 MB + 0.1 MB deformation texture. No CPU copies
  are kept; only the current character's grooms are downloaded (other files: a 1 KB header read).
* A non-instanced, index-free draw (6 vertices per segment) was tried and doubled the close-up
  cost (vertex shader without vertex reuse) — keep the instanced strip.

## Load time (dev server, Browser pane displayed)

Phase 4 (claude/PLAN_ALL_CHARACTERS.md) made every image KTX2. The published packs load in
1.4–2.1 s when seen before and 2.9–4.9 s the first time, ~0.2–0.4 s slower than the table below:
the small maps' Basis transcodes. The table is the earlier state, large maps only. The per-step
breakdown is in the plan's Phase 4 results.

Test on the groom characters (Kioko Groom, Realestate Groom, Formal OW F3 Groom, CineMale02 Groom), switching from a
light character (Chef F 1) each time. Keep the pane displayed: a hidden pane throttles it, and a GPU
busy with another app (e.g. the Unreal editor) inflated the first frame's GPU wait to 2–3.7 s.
Check `document.visibilityState === 'visible'` first: with the app window minimised or covered the
pane still counts as displayed, but the page runs at 10 fps and every step takes 2–3× as long.

| Groom character | GLB (KTX2) | Strand hair | Loaded per switch | First time in a session | Seen before |
| --- | --- | --- | --- | --- | --- |
| Kioko Groom | 39.1 MB (source 53.3) | 7.4 MB | 47 MB | 3.0 s | 1.1–1.3 s (source 1.1 s) |
| Realestate Groom | 42.4 MB (source 48.3) | 16.8 MB (4 grooms) | 59 MB | 4.0 s | 1.7–1.8 s (source 1.7 s) |
| Formal OW F3 Groom | 35.3 MB (source 40.4) | 7.4 MB | 43 MB | 2.7 s | 1.1 s (source 1.0 s) |
| CineMale02 Groom | 37.2 MB (source 43.8) | 10.8 MB (5 grooms) | 48 MB | – | ≤ 1.7 s |

`Models/<name>.glb` are KTX2 conversions (`scripts/ktx2-textures.mjs`) of `Models/Source/`: the
4096² head maps (PNG normal 13–17 MB, JPEG roughness 5–7 MB) and the 2048² cloth maps become Basis
textures that stay compressed on the GPU (BC7, 1 byte/texel instead of 4); the roughness map is
scaled to 2048². GPU texture memory with a groom character loaded (whole viewer at a 971×1111
canvas, shadow maps / post targets / environment included): 743–811 MB → ~470 MB (a hidden pane
shows less: smaller render targets); the character's own large maps 277–341 MB → 53–69 MB. The skin means match the source within 0.3 % (stored in the image extras).

The roughness map is mostly pore noise: at 4096² it was 13–15 MB as UASTC λ1 and 11–12.5 MB at λ3
(against the 5–7 MB JPEG; ETC1S, 2.5 MB, lost too much: 26 dB against 36.5 dB). At 2048² λ1 it is
~4.2 MB, and an averaged close-up of the nose / cheek is within 0–0.5 dB of the run-to-run noise
floor against the source (two loads of the same source file differ more than that, visibly). A
lossless normal map or a UASTC colour map didn't get closer.

Where a load of a character seen before goes (KTX2 files): reading the GLB 0.1 s, the character
(parse, Basis transcode, TSL materials) 0.5–0.62 s (source 0.44–0.52 s: the 4096² normal map's
Basis transcode is the slowest job; 8 workers instead of 4 change nothing), strand hair 0.14–0.15 s
(Realestate's four grooms 0.57 s, binding the beard / moustache roots to the face), settings and
idle clip 20–40 ms, the first frame on the CPU 0.31–0.45 s, the GPU finishing it 0–50 ms. The first
time in a session the GPU wait is 1.0–1.7 s (the driver compiling the pipelines).

* Before `retainPipelines` and the named morph buffer, every load paid that GPU compile again:
  2.2–4.1 s per switch. Earlier steps: the idle animation went from a 24 MB FBX parsed per switch
  (1.7–4.5 s) to a 2 MB GLB parsed once (~25 ms); no shader compiles after the loader hides.
* What still compiles synchronously outside the character's materials: shadow maps (5–6), a few
  post quads, three's SSS quad (it bakes a changing constant, so each rebuild is a new shader) and
  the two passes of double-sided blended hair cards.
* Over the network the download dominates (49–66 MB per groom character); meshopt geometry or a
  2048² roughness map would cut it.
* Comparing renders: blinks, gaze and the strand LOD (eased over wall time, so the brows' density
  depends on when a frame is taken) make two loads of the same file differ by ~35 dB PSNR, more than
  texture compression does. Average 24+ frames and compare skin-only regions.
* Skin averages (albedo mean for the cavity term, roughness / specular means) skip painted hair:
  CineMale02's base colour (the BP's `Head_M2_C`) has the hairline and brows painted in, 14 % of the
  skin texels, which pulled the albedo mean from 0.42 to 0.30 (less cavity, a shinier face). Texels
  darker than 0.2 of the median luminance are left out (`skinTexels` in CharacterMaterials.js and
  the same rule in ktx2-textures.mjs); it changes nothing for Kioko and Realestate, Formal 1.2 %
  (her stored value predates it).
* KTX2Loader finds its transcoder at `new URL( '../libs/basis/…', import.meta.url )`. Vite's dev
  pre-bundling moved it to `.vite/deps`, where that URL got index.html (`Unexpected identifier
  'html'` in the worker, and the load never finished): it is excluded in `vite.config.js`. The build
  emits the transcoder as hashed assets.
* Character files (`Export/`, scripts/pack-character.mjs): Kioko 46.9 MB, Realestate 59.5 MB,
  Formal 43.1 MB, CineMale02 48.3 MB (the KTX2 .glb plus 7.4 / 16.8 / 7.4 / 10.8 MB of grooms and
  ~0.4 MB of eye maps). CineMale02's packed file and its separate files both loaded in 1.7 s (with
  a heavier 14.5 MB hair groom, since replaced by the BP's own `Del_hair13`). A load
  of one seen before takes as long as the separate files (1.2 / 2.0–2.2 / 1.2 s measured against
  1.3–1.5 / 2.0–2.6 / 1.3 s in the same session); reading the packed grooms' headers is 1–4 ms. The
  panel's export of a loaded character takes ~0.16 s.
* Strand storage buffers (`StorageBufferAttribute` read through `storage()`) aren't freed by
  `geometry.dispose()`: `HairStrands.detach` deletes them from `renderer._attributes` (storage
  memory grew 29 → 61 → 75 MB over switches before).
* Shader-code determinism checklist (a difference anywhere means a recompile): name every buffer
  node (`.setName()`; unnamed ones become `NodeBuffer_<id>`, three's own included: bones and morph
  weights are named in MultiInfluenceSkinning.js); give placeholder textures Linear
  filtering (a Nearest `DataTexture` is read with `textureLoad`, a different code path); set a
  swapped texture node's value from the material at build time (`SkinMaterial.setup`): three gives
  nodes holding the same texture one binding, so the binding layout depended on update order.
  To find a cause, diff the two `fragmentProgram.code` / `vertexProgram.code` strings of
  `renderer._pipelines.caches` entries with the same program name.

## Known limitations

* The exported characters' skin roughness maps are only 512², so pore-level gloss variation is
  missing on them; Pia Head uses the 4096² MetaHuman SRM map instead (see README, Test models).
  Others can take one through Look > Head maps > Roughness (a file named *SRM* brings its specular).
* Strands are rigid to the head bone (no simulation / collision); the bob pokes through helmets etc.
* Eyebrow hairs move/rotate with their root triangle but don't bend; extreme expressions can push
  them slightly into the skin. Motion vectors ignore the blendshape motion (slight TRAA smear while
  an expression changes).
* Painted brows in the face textures stay under the strand brows.
* Only one scalp groom + one facial groom per character at a time.
* Eyes: 43 library characters have no MetaHuman in AS_MH, so no Unreal eye maps (`Models/Eyes`);
  they use the 512² glTF eye texture (soft, darker iris). Both eyes use the left eye's maps. The tear line
  needs the common head layout: Jesse and Saudi_Woman_3 have none. The shared config's iris recolour (Iris tint 1, `#7d501c`,
  Iris bright 0.78) was tuned on the old, darker 512² iris and reads amber on the brighter baked
  iris maps.
* Morph normals: the exports carry none, and only the blinks get computed ones (BlinkNormals.js;
  all targets cost ~0.3 s and doubled the morph texture). Other expressions (smile, brow raise, …)
  still shade with rest-pose normals. Clay mode's override material doesn't apply the blink normals.
  Only Pia has the Unreal blink map (`Models/Face`), which lightens the fold's painted shadow.
* `geometry.computeBoundingBox()` on a MetaHuman head sweeps every morph target (~3M vertices,
  ~70 ms): use the rest positions when a box is only needed for the rest pose. In Unreal, Pia's own skin material
  instance doesn't set its animated maps either (they fall back to flat grey = no change); the
  viewer uses the ones in her `Face/Textures` folder.
* KTX2 maps: a `.ktx2` eye / blink / teeth map can't be read back on the CPU, so nothing may
  measure one (the eye and teeth normals are DirectX by convention). It loads only once a character
  has loaded, because the KTX2Loader needs the renderer (`setKtx2Loader`). A production build drops
  every map image that has a `.ktx2` beside it, so run `scripts/ktx2-maps.mjs` after changing a map.
* Every groom character logs three's `AttributeNode: Vertex attribute "position" not found on
  geometry` while its shaders build (7–11 times). It is harmless and predates the KTX2 work.
* Teeth: every character wears the common Unreal teeth set (Pia's, `Models/Teeth/Common_Teeth_*`),
  so the painted-atlas TeethMaterial path only runs when that set is missing. The Unreal path skips the micro normal and the 2 mm depth offset, and ignores the
  Teeth sliders other than Mouth shadow.

## Open to-dos

1. Cheaper close-ups: keep hair out of the pre-pass or render it at reduced resolution.
2. Hair simulation / collision.
3. GPU texture memory still creeps ~0.5–1 MB per character switch (source and KTX2 files alike).
   It's one texture per load of a plain library model (Chef F 1). Reloading a published pack
   (Kioko ×3) stays flat.

Done: freeing CPU copies after upload, header-only groom discovery, storage-buffer strand data
(no big index buffer), spatial grid for the eyebrow binding.
