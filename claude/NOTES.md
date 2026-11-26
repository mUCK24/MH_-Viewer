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

## Hair flicker / thinning (Formal M3 Full, face shot, 1024×768, grain off)

Measured as % of pixels whose colour changes by more than 12/765 between consecutive frames on a
still image (idle and turntable stopped, frames pumped by hand, see above). Film grain must be off
(`viewer.post.set( 'grain', false )`) or it dominates (~10 %).

* No grooms 0.35 %; all grooms, `specularAA` 0: 3.05 %; `specularAA` 8 (default): 2.1 %.
  (Older build, curly fade alone: 4.8 % → 2.7 %.)
* Preview render style: 0.49 % (opaque ribbons, no dithered coverage).
* Beard + moustache darkness kept vs. the face shot (sum of darkening × distance²): 96 % at 1 m,
  90 % at 2 m, 97 % at 4 m with the per-strand dither offset. Before it, an older build kept only
  46 % at 4 m.

## Skin look (Formal M3 face shot vs Unreal)

What made the skin look worse than in Unreal, and what fixed it (Nov 2026):

* `albedoGain 2` + `contrast 1.29` were applied to every character; Formal M3's albedo is clean, so
  it came out orange and blotchy. Now 1 / 1, with the per-character `skinAlbedoScale` for the baked
  maps (Shared config in ARCHITECTURE.md).
* The back-scatter lobe had no thickness test: the rim light behind the head lit the whole face
  orange through the skull. Now limited to edge-on surfaces (ear rims, nostril wings).
* The `portrait` rig was warm (0xffe2c0 key, amber soft boxes): now ~5800 K whites. Tone mapping
  ACES (closest built-in to Unreal's filmic curve; Neutral looked flat and orange, AgX washed out),
  exposure 1.05.
* `lobeMix 1` disabled the broad 1.3× lobe (now 0.15), normals ran at 1.92× (now 1), roughness
  ×1.25 (now 0.9), RCAS sharpness 0.25 (strong; now 0.8), shadow softness 4 cm (now 1.5 cm).
* `ao: ssgi` darkened direct light and highlights too (`color × giAO`) and removed specular
  occlusion; GTAO is the default again. SSGI's darkening had been hiding over-bright hair.
* Real diffusion: screen-space SSS (SkinSSS.js) — the old normal-blur / wrap fake only acted on
  direct light, so shadow edges stayed grey.
* The rim light now casts a (half-size) shadow: unshadowed, it put a white specular sliver inside
  the far ear.
* Contact shadows at 0.85 flickered once the SSS blur spread their noise under facial hair (4.5 % of
  face-shot pixels changing per frame); at 0.5 it is 1.7 % (1.96 % without SSS before).

Strand hair went grey / white without SSGI, for three reasons (all in `HairLightingModel`): the TT
(back-lit) term let a light behind the head through dark hair at `sqrt( albedo )` everywhere (now
`albedo^0.75`, at the groom's silhouette only), TRT was tinted by `sqrt( albedo )` (now
`albedo^0.75`), and the normalised Kajiya-Kay lobes peak several times above Marschner's R, so a key
light saturated dark hair into white streaks (Pia's bob): strand params `highlight` = 0.15. GTAO also
darkens hair's direct light (`frameParams.directAO`, the groom's self-occlusion). Facial hair shine
0.15 (brows) / 0.25 (beard, moustache).

No Unreal reference frame was available for this pass (the UE editor wasn't running), so values
were judged against physical plausibility; the open gaps (exact MetaHuman Subsurface Profile values,
SRMF specular / fuzz channels, micro-normal) are listed in `reports/Realistic realtime skin
rendering.md`.

Pore detail (follow-up): Formal M3's SRMF R channel is a strong per-texel specular / cavity map
(skin average 0.59, pores and creases dark) and is now used; the A (fuzz) channel is still unused.
The tiling micro-normal is mip-averaged away beyond a close-up at 40 repeats (tried first), so it runs
at 16 repeats; at a face shot it mostly shows as breakup inside highlights. The saved skin `specular`
(0.72 → F0 ≈ 0.02, below Unreal's 0.35 → 0.028) and roughness (×1.08 → 0.65 average) keep the
face matte; `specular` 1.2-1.4 brought the sheen on nose / forehead closer to a MetaHuman render.

## Viking_F fixes (in the .glb)

The library export had the helmet as plain painted cloth (metallicFactor 0 on the whole "Cloth2"
atlas) and the fur ("Cloth1") with a base-colour image that is black except for its alpha, the real
colour being a second image wired to emissive x0.2. `scripts/viking_f_fix/fix_viking.py` rewrites
the .glb from the original: Cloth2 gets metallicFactor 1 and a 2048² roughness/metal map whose B
(metal) is 1 only on the helmet dome + face guard (found as mesh components above the neck, wider
than 15 cm; not the horns / rope), helmet roughness x0.75 and albedo x3.5 (linear, iron); Cloth1 is
renamed "Fur" with base colour = albedo rgb + cut-out alpha; emissive removed from both. Viewer side:
ClothMaterial reads per-texel metalness (metalness map B x factor; other library exports have
factor 0) and materials named "Fur" are alpha-hashed (TRAA) instead of cut at 0.5. Follow-up: the fur atlas is 77 % transparent with black rgb there, which
filtering / mips mixed into the strands; the script fills it with each strand's nearest colour and
blurs the binary alpha by 0.8 texel (coverage x1.2) for soft strand edges. "Fur" meshes cast no
shadow: the cards' self-shadowing made the collar near black. Fur colour x0.7 (linear). The fur's `head` / `neck_02` / `FACIAL_*`
skin weights (1417 of 26520 vertices) are moved to `spine_05`, so the collar no longer turns with the
head; `neck_01` and the shoulder influences stay.
Bracers: each forearm's outer plate (a ~20-triangle part) has a dark leather layer within ~1 mm of it,
facing the same way and skinned more to the hand / thumb, so the two z-fought and the leather poked
through as black spikes. The script makes the leather triangles lying on the plates degenerate
(66, hidden under the plates anyway) and gives the vertices within 1-2 cm of a plate its skin weights.
Pushing the leather 3-4 mm behind instead left specks at the plate's rim.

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
