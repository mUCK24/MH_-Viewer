# Demo video script — MetaHuman Viewer (three.js WebGPU)

**Working title:** *Unreal-grade MetaHumans in the browser*
**Length:** ~2:00 · **Format:** 1920×1080, 60 fps, 16:9 · **Voice:** Kokoro `am_michael` (US male, local TTS; `Video/narrate.py`)
**Characters:** Pia (Pia Head, the Testing config) and CineMale02 (groom only, facial hair)

The story, short: *the same MetaHuman file, the stock three.js way vs. our shaders, then that every
setting is live, then skin, eyes and hair one beat each.* The comparison and the live tuning come
first; the .hair format section (the pipeline diagram) follows the hair; the performance numbers are left out (the long 3:11 cut, with
them, is kept as `Video/Captures/Cut/pia_cut_long_3m11.mp4`).

---

## 0. Opening (0:00–0:07)

| Visual | Pia head and shoulders from a three-quarter angle, a slow orbit towards the front (`00_cold_open`, first 7 s). |
| --- | --- |
| VO | "An Unreal MetaHuman, running in real time in a browser tab." |
| On screen | **MetaHuman Viewer** · Unreal MetaHumans · three.js · WebGPU |

## 1. Comparison (0:07–0:18)

| Visual | Stock three.js materials and her hair cards, then a wipe to our render at 5.6 s (`02_baseline_wipe`, first 11 s). |
| --- | --- |
| VO | "Stock three.js materials give you plastic skin, painted eyes and flat hair cards. Here it is with our shaders." (the second sentence on the wipe) |
| On screen | corner labels **three.js standard** / **custom shaders**; then **Custom shaders** · skin · eyes · strand hair · same file, same lights |

## 2. Live tuning (0:18–0:35)

| Visual | The slider panel drawn into the frames: skin (SSS amount off and up, brightness, roughness), then hair (melanin, redness, shine), 8.5 s each. |
| --- | --- |
| VO | "Nothing is baked: every skin setting is a live shader value. Hair colour and shine work the same way." (the second sentence on the hair clip) |
| On screen | **Live tuning** · every slider is a shader value |

## 3. Skin (0:35–0:42)

| Visual | Stock three.js, then the divider slides slowly across to ours from 1.2 s to 5.7 s (`03_skin_split_wipe`, first 7 s). |
| --- | --- |
| VO | "Light scatters inside the skin, so shadow edges turn soft and warm." |
| On screen | **Skin** · subsurface scattering · per-pore specular |

## 4. Eyes (0:42–0:52)

| Visual | One eye, stock wipes to ours at 2.6 s (`04_eye_wipe`, first 10 s). |
| --- | --- |
| VO | "The eyes refract through the cornea onto a recessed iris, so it has real depth as the camera moves." |
| On screen | **Eyes** · refractive cornea · iris depth · strand lashes |

## 5. Hair (0:52–1:17)

| Visual | Upper-body orbit, hair cards wipe to strands at 7.5 s (`05_hair_orbit_wipe`), then the hair close-up while the light circles (first 9 s) and the macro on the ends (first 6 s). |
| --- | --- |
| VO | "Hair is the biggest difference. Real-time engines fake it with textured cards: see-through planes that sort badly and shine like one sheet of plastic. This is the real Unreal groom, almost 85,000 strands, each one drawn on the graphics card. The shading is a strand model: a primary highlight, a coloured secondary highlight, and light passing through from behind." (the groom sentence after the wipe) |
| On screen | **Hair** · cards → 84,913 strands from the Unreal groom; then primary highlight · coloured secondary highlight · light through from behind |

## 6. The `.hair` format (1:17–1:48)

| Visual | Motion-graphics card on the viewer's background: the pipeline builds one node at a time, `Unreal groom → .ucurves → groom2hair → .hair → WebGPU`, each with a caption. |
| --- | --- |
| VO | "Unreal has no way to export a groom, so we pull the strands straight out of the editor, fit them onto the character's scalp, and pack them into `.hair`: 12 bytes per strand point, read directly by the shader. Her whole haircut is 23 MB on the graphics card, a quarter of a naive mesh, and it loads in under a fifth of a second. Each file knows which character it belongs to, so you just drop it in." |
| On screen | **The .hair format** · Unreal has no groom export; editor dump · raw strands · fit roots · pack · 12 bytes / point · one draw per layer; 4× less graphics memory · ~0.17 s load · roots fitted to ~3 mm |

## 7. Facial hair (1:48–1:55)

| Visual | CineMale02 close-up, brows, lashes, beard and moustache (`07_cine_face`, first 7 s). |
| --- | --- |
| VO | "Brows, lashes and beards too, bound to the skin as the face moves." |
| On screen | **Facial hair** · brows · lashes · beard · moustache |

## 8. Outro (1:55–2:00)

| Visual | Pia, upper-body turntable (`09_outro_pia`, first 5 s). |
| --- | --- |
| VO | "MetaHumans, Unreal quality, in the browser." |
| On screen | **MetaHuman Viewer** |

---

## Shots

Shot files are in `Video/Shots/`, recorded under the **Testing** config on Ultra with 2×
supersampling (`http://localhost:5174/?mode=testing`, see `Video/README.md`). Then
`bash Video/composite.sh` (wipes and split), `python Video/narrate.py` (the voice) and
`python Video/cut_pia.py` (the cut). In the cut a clip can be part of a take: `( file, from, to )`.

| Section | Shot file | Takes | Length | In the cut |
| --- | --- | --- | --- | --- |
| 0 Opening | `00_cold_open` | lit | 8 s | 0–7 s, title over it |
| 1 Comparison | `02_baseline` | standard, lit | 15 s | 0–11 s, wipe at 5.6 s |
| 2 Live tuning | `05b_skin_tune` | lit | 8.5 s | slider panel in the frames |
| 2 Live tuning | `05b_hair_tune` | lit | 8.5 s | slider panel in the frames |
| 3 Skin | `03_skin_split` | standard, lit | 10 s | 0–7 s, divider slides across 1.2–5.7 s |
| 4 Eyes | `04_eye` | standard, lit | 27 s | 0–10 s, wipe at 2.6 s |
| 5 Hair | `05_hair_orbit` | standard, lit | 10 s | wipe to strands at 7.5 s |
| 5 Hair | `05_hair_closeup` | lit, standard | 12 s | lit, 0–9 s |
| 5 Hair | `05_hair_macro` | lit | 9 s | 0–6 s |
| 6 The .hair format | (none) | | 31 s | a slate with the pipeline diagram |
| 7 Facial hair | `07_cine_face` | lit | 10 s | 0–7 s |
| 8 Outro | `09_outro_pia` | lit | 6 s | 0–5 s |

Not in the short cut (spares, from the long version): `01_title`, `03_skin_scatter`,
`07_cine_orbit`, `08_performance`.

Lighting notes from the drafts (Testing config):
* The Testing config has no body clip (rest pose), so the shots play `MetaHuman Idle` themselves.
  The idle is calmest from 28 s to 41 s (`animationTime`), so the close-ups start there.
* Most shots keep the config's rig rotation, 180. The scatter shot uses 125–135, the hair close-up
  sweeps 150–250 and the macro uses 210. Past about 270 and from 40 to 120, the strands turn grey or
  pink and the skin floods red at the jaw.
* Judge the hair at 960 px wide or more: the 480 px drafts thin the strands to a pink frost that
  isn't there at 1080p.

## What must exist before filming

1. **Comparison view: done.** The toolbar's **three.js** render mode shows the file's own glTF
   materials (three.js MeshStandard / MeshPhysical) and its hair cards instead of the strands, under
   the same lights, shadows, TRAA and tone mapping, so only materials and hair change. One fix is
   applied to the raw file: the emissive copy of the base colour, which would make everything glow
   flat, is dropped. Use Pia (or Pia Head) for sections 2–5: her file still has its hair cards.
2. **The male character:** a `.glb` + its `.hair` grooms in place. Fill in his name, strand counts
   and the facial-layer numbers in sections 7 and 8. **His `.glb` must keep its hair cards** for
   the comparison: `Realestate_Groom.glb` had them stripped, so the three.js view shows him bald.
   Either keep the cards in the new file (the strands hide them automatically) or film his "before"
   shot from the card version (`Realestate.glb` from the MH2Web library).
3. **Capture method: done.** The recorder (`Video/README.md`) renders each shot frame by frame to
   MP4 at 60 fps. A shot's `lit` and `standard` takes are pixel-aligned (same camera, animation and
   blinks), so the split screens and wipes are two takes combined in ffmpeg or an editor.
4. **Settings:** film in Viewer mode with `Settings/Default.json`, quality **Ultra** (SSGI on), UI
   hidden, the MetaHuman Idle animation playing.

## Fact sheet (keep the narration honest)

| Claim in VO | Source |
| --- | --- |
| Burley diffusion, like Unreal's Subsurface Profile (Burley) | ARCHITECTURE.md › SkinScatter |
| Dual-lobe GGX, per-pore specular from SRM maps | ARCHITECTURE.md › SkinMaterial, Packed SRM |
| Eye after Unreal's MetaHuman eye, refraction IoR 1.41, caustics, limbal ring | ARCHITECTURE.md › EyeMaterial |
| Pia's bob: 84,913 strands | README.md |
| 12 bytes per strand point; bob 23.3 MB GPU (was 91.3 MB) | NOTES.md › Performance |
| Bob loads in ~0.17 s; roots fit to ~3 mm | NOTES.md, GROOM_PIPELINE.md |
| Face close-up 12.0 ms with bob (LOD), 6.0 ms without; body ≈ +0 | NOTES.md › Performance (1920×1440, High) |
| Facial strands follow blendshapes; blended, not dithered | ARCHITECTURE.md › Strand hair |

Things **not** to claim: hair simulation or collision (strands are rigid to the head), wrinkle maps
for every expression, or that it is identical to Unreal.

## Open questions for you

* Narration: your own voice, a TTS voice, or captions only?
* Music: is there a track you have the rights to, or should it be a royalty-free ambient bed?
* Where it will be posted (YouTube, LinkedIn, X, …): sets the length (2:45 vs. a 60 s cut) and
  whether we need a 1:1 or 9:16 version.
