# Character Viewer

A web viewer for realistic 3D human characters, built to get as close to Unreal Engine
character rendering as a browser allows.

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # static site in dist/
```

Put `.glb` files in `Models/` and they show up in the model picker automatically. You can also
drag and drop a file onto the page, or open a whole folder of `.glb` files (the folder button, `O`,
or drop the folder) and step through them with `←` `→`. To open a specific model, use `?model=Firefighter M`.
Add `?debug` to get TSL shader stack traces in dev.

Shortcuts: `1` `2` `3` switch camera shots, `T` turntable, `S` settings, `P` screenshot, `F` fullscreen,
`O` open folder, `←` `→` previous / next file in it.

## Why this stack

| Option | Verdict |
| --- | --- |
| **three.js r186 + WebGPURenderer + TSL** ✅ | Ships GTAO, SSGI, TRAA, screen-space shadows, bloom and DoF as node passes. You can replace the lighting model with your own shader code (needed for skin). Falls back to WebGL 2 automatically. Largest ecosystem. |
| Babylon.js | Has a built-in screen-space SSS post-process, but customising the lighting model goes deeper into the engine. |
| PlayCanvas | Its WebGPU support is less mature and it has no skin-specific shading. |
| Unreal Pixel Streaming | Real Unreal quality, but needs a GPU server for each viewer, adds latency and costs money per viewer. |
| Sketchfab embed | Gives you no control over the skin or eye shading. |

## Rendering pipeline

```
pre-pass (depth, normals, velocity)
  ├─ GTAO (half-res, temporal)     ─► indirect light only, as in Unreal
  └─ screen-space contact shadows  ─► key light
scene pass (HDR)  ─► [SSGI on Ultra] ─► + bloom ─► TRAA ─► [DoF on eyes]
  ─► AgX / ACES / Neutral tone map ─► sharpen ─► vignette + grain
```

* **Skin** (`src/viewer/materials/SkinMaterial.js`): a custom TSL lighting model. It blurs the
  normal separately per colour channel, wraps diffuse light past the shadow line with a red tint,
  uses Unreal's dual-lobe GGX specular (0.75× / 1.3× roughness, 0.85 mix) and adds back-scatter
  so ears glow when lit from behind.
* **Eyes** (`src/viewer/materials/EyeMaterial.js`): the view ray is refracted through the cornea
  onto a recessed iris (parallax), with pupil size / colour, iris recolouring, limbal ring, an
  iris caustic and a wet clear-coat cornea. **Lashes and hair cards**: alpha-hashed, then resolved
  by TRAA, so they need no sorting and avoid blending artefacts. **Eye occlusion**: a multiplied
  soft shadow.
* **Strand hair and eyebrows** (`src/viewer/hair/HairStrands.js`): the characters' real Unreal
  grooms, converted to `.hair` files in `Hair/` (see `claude/GROOM_PIPELINE.md`), rendered as
  camera-facing ribbons with Marschner-style shading, alpha-hashed coverage, shadows and
  coverage-preserving LOD. Eyebrows follow the face's blendshapes.
* **Default "Unreal" look**: Khronos Neutral tone mapping (keeps albedo hues; AgX desaturates), exposure 1.85, a frontal soft key from camera-left and a flat charcoal backdrop. These were tuned against a UE render of the same character: jacket ≈ (204,168,120) vs UE (211,181,130), backdrop 30 vs 34.
* **Studio**: a procedural HDR environment made of softboxes (filtered once into a PMREM), plus
  matching shadow-casting lights, a shadow-catcher floor and a gradient backdrop. There are four
  presets. Shadow softness is set in centimetres.
* **Character**: units are normalised (cm/mm exports become meters). Faces get idle blinks,
  saccades and breathing, plus expression presets driven by MetaHuman `CTRL_expressions_*` or
  ARKit-style morph names.

## Asset fixes applied at load time

The material system (`CharacterMaterials.js`) sorts materials into roles by name and fixes common
export problems:

* `emissive = baseColor` hacks are removed, because they flatten all lighting.
* Unlit teeth get proper lit shading, and missing normals are generated.
* "Hide" / near-zero-alpha helper meshes are hidden.
* Lash alpha boost (baseColor alpha > 1) is kept as coverage.
* 16× anisotropic filtering is applied to every texture.

## Getting the most out of the assets (recommended export settings)

The example `Firefighter_M.glb` is a MetaHuman export with 2K albedo/normal maps and 512px
roughness maps, all as WebP. These changes give the biggest quality jump:

1. **4K head textures** (albedo, normal, roughness). The face fills the screen in close-ups.
2. **Export clean albedo, without baked AO or lighting.** The "complete"/"baked" maps already
   contain shading, so the real-time AO and lights darken those areas twice.
3. **Add a cavity/AO map and a separate specular map for the head**, and a **thickness/SSS mask**
   (ears, nose, lips). These can be wired into `SkinMaterial`.
4. **Use KTX2 (UASTC for normals, ETC1S/UASTC for colour) with Meshopt geometry** through
   [glTF-Transform](https://gltf-transform.dev). The viewer already decodes both. Textures stay
   compressed on the GPU, use about 4–6× less VRAM and load faster:
   ```bash
   npx @gltf-transform/cli uastc in.glb out.glb --level 4 --slots "{normalTexture,occlusionTexture}"
   npx @gltf-transform/cli etc1s out.glb out.glb --slots "baseColorTexture"
   npx @gltf-transform/cli meshopt out.glb out.glb
   ```
   (needs `toktx` from KTX-Software installed)
5. **Hair**: strand grooms can't go through glTF, so they are exported separately from Unreal and
   converted to `.hair` (see `claude/GROOM_PIPELINE.md`). Card hair in the glTF still works and is
   picked up as `hairCard` by name.

## Next steps toward full Unreal parity

* Screen-space Burley diffusion for skin (a separable blur of only the diffuse lighting, using an
  MRT mask) on top of the current shader approach.
* Hair simulation / collision, and the memory savings listed in `claude/NOTES.md`.

See `claude/README.md` for the full hand-over (setup on another machine, architecture, groom
pipeline, gotchas).
