# Current viewer skin rendering audit (Z:\MH_-Viewer, three.js r186.1 WebGPU / TSL)

Scope: what the viewer does today for skin, and what it lacks compared with UE5 MetaHuman skin (Subsurface Profile / Burley SSS, dual specular, micro normals, cavity, transmission, specular occlusion, filmic tone mapping, area lights, contact shadows, TRAA). This is a local code audit: every "source" below is a file in the repo (paths relative to `Z:\MH_-Viewer`) or a measurement made with a read-only script on the `.glb` files (scripts in the session scratchpad, not in the repo). Statements about how UE5 does things are background knowledge, not verified in this audit; they are marked as such and kept in Inferences / Gaps.

The active look is: the `portrait` light preset + the shared config `Settings/Default.json`, applied on every character load ([claude/ARCHITECTURE.md:223-228](claude/ARCHITECTURE.md); order in [src/viewer/Settings.js:158-177](src/viewer/Settings.js): preset first, then lighting overrides, then `skin` uniforms).

---

## 1. Subsurface scattering: how is it done, is there real diffusion?

### Takeaway
There is no real diffusion at all (no screen-space or texture-space blur of irradiance). SSS is faked inside the direct-light BRDF only: per-channel normal blending towards the interpolated vertex normal, a very narrow red-tinted wrap at the terminator, and a view-dependent "back-scatter" lobe. Ambient/IBL light, shadows and contact shadows get no scattering at all, so shadow edges stay grey/hard and the skin reads as "painted plastic" compared with UE's Burley SSS.

### Cited Findings
- Header comment states the intent: "Real-time skin approximation in the spirit of Unreal's Subsurface Profile shading model, built from techniques that hold up without a screen-space diffusion pass" — [src/viewer/materials/SkinMaterial.js:10-24](src/viewer/materials/SkinMaterial.js)
- `SkinLightingModel extends PhysicalLightingModel` and overrides **only `direct()`**; `indirect()` (env diffuse/specular, AO) is inherited unchanged from three's `PhysicalLightingModel` — [SkinMaterial.js:74-125](src/viewer/materials/SkinMaterial.js); inherited indirect path at [node_modules/three/src/nodes/functions/PhysicalLightingModel.js:745-895](node_modules/three/src/nodes/functions/PhysicalLightingModel.js) (found via grep of `node_modules/three/src`, three version 0.186.1 per `node_modules/three/package.json`).
- **Per-channel normal blur:** three normals `mix( N, Ng, normalBlur.{x,y,z} )` where `Ng = normalViewGeometry` (interpolated mesh normal, i.e. normal map removed) — [SkinMaterial.js:80-87](src/viewer/materials/SkinMaterial.js). Values: default `normalBlur (0.84, 0.445, 0.252)` — [SkinMaterial.js:26](src/viewer/materials/SkinMaterial.js); same in config — [Settings/Default.json:24-28](Settings/Default.json). So red diffuse sees only 16 % of the normal map, blue 75 %.
- **Wrap:** `wrapped = (ndl + w) / (w + 1)`, then `scattered = wrapped / (w + 1) − lambert`, clamped ≥ 0, times `scatterTint` — [SkinMaterial.js:89-94](src/viewer/materials/SkinMaterial.js). Wrap values `(0.105, 0.04, 0.02)` — [SkinMaterial.js:27](src/viewer/materials/SkinMaterial.js), [Default.json:29-33](Settings/Default.json); tint `(1.0, 0.32, 0.18)` — [SkinMaterial.js:28](src/viewer/materials/SkinMaterial.js), [Default.json:34-38](Settings/Default.json).
- The `unreal` light preset (not the active one) uses a much wider wrap `[0.5, 0.2, 0.1]` plus `albedoGain 1.95, saturation 0.92, roughnessMul 1.45, specular 0.4, lobeMix 0.7` — [src/viewer/Studio.js:26](src/viewer/Studio.js). The active `portrait` preset has no `skin` block — [Studio.js:60-75](src/viewer/Studio.js) — so skin params are reset to `SkinMaterial` defaults ([Viewer.js:324](src/viewer/Viewer.js), `applySkinLook`) and then overwritten by `Default.json`.
- **Back-scatter ("transmission"):** `pow( saturate( V · −normalize( L + 0.25·Ng ) ), 4 ) × saturate( −Ng·L ) × backScatter(0.35) × backScatterColor (1, 0.22, 0.12) × lightColor × diffuseColor` — [SkinMaterial.js:115-121](src/viewer/materials/SkinMaterial.js); values [SkinMaterial.js:33-34](src/viewer/materials/SkinMaterial.js), [Default.json:43-48](Settings/Default.json). No thickness map or thickness estimate is used: every surface facing away from a light gets it (back of the neck, back of the head, not just ears / nostrils).
- The scattering is computed from `lightColor`, which in three already includes the shadow-map and contact-shadow factor, so shadowed regions are simply darker; nothing bleeds red into the shadow penumbra — inference from [SkinMaterial.js:101-103](src/viewer/materials/SkinMaterial.js) and the shadow context injection in [src/viewer/PostFX.js:127-131](src/viewer/PostFX.js).
- `PostFX` imports `sss` from `three/addons/tsl/display/SSSNode.js` — this is **Screen-Space Shadows (contact shadows), not subsurface scattering**: "Post processing node for applying Screen-Space Shadows (SSS) to a scene" — [node_modules/three/examples/jsm/tsl/display/SSSNode.js:11-19](node_modules/three/examples/jsm/tsl/display/SSSNode.js); used at [PostFX.js:9, 101-119](src/viewer/PostFX.js).
- Docs summarise the model as "per-channel normal blur, wrapped red-tinted diffuse, dual-lobe GGX (0.75×/1.3× roughness), back-scatter" — [claude/ARCHITECTURE.md:52-53](claude/ARCHITECTURE.md). No SSS to-do is listed in [claude/NOTES.md:312-327](claude/NOTES.md).

### Inferences
- **The wrap term is almost inert with the shipped values.** Worked through the formula at [SkinMaterial.js:89-94](src/viewer/materials/SkinMaterial.js) with red wrap 0.105: at N·L = 0 the added red is 0.105/1.105² ≈ 0.086; at N·L = 0.5 it is (0.605/1.105)/1.105 − 0.5 ≈ −0.004 → clamped to 0. The wrapped value is divided by (1+w) **twice** (line 89 and again line 93), so the scatter only exists in a band of roughly N·L ∈ (−0.1, +0.1) in red and ~±0.02 in blue. Red bleed at the terminator is a few percent and very narrow: no visible soft, warm light falloff of the kind Burley/pre-integrated skin gives.
- Normal blurring towards the *vertex* normal is a crude stand-in for diffusion: it removes pores/wrinkles from red diffuse but does not blur albedo, shadow edges, AO, or the lighting of fine geometric features (nostril rims, eyelids, lip corners), which is where UE's screen-space Burley blur is most visible.
- Indirect (environment/PMREM) diffuse uses the full-strength, 1.92×-scaled detail normal with plain Lambert (inherited `indirectDiffuse`), so in the soft-box-lit areas — most of the face in a portrait preset — the skin gets *no* SSS softening at all; pores look crunchy in fill light.
- Background (not verified here): UE5 MetaHuman skin uses the Subsurface Profile shading model with a screen-space Burley diffusion pass (per-profile mean free path / scatter radius, ~1.2 cm world scale for MetaHumans) plus transmission driven by the profile and a thickness-ish shadow-map term. None of that diffusion exists here.

### Gaps
- Not measured visually (no screenshots taken); the "almost inert" conclusion is from the formula, not a rendered A/B.
- Did not verify whether three's `lightColor` passed to `direct()` already includes the contact-shadow factor for *every* light or only the key light (contact shadows are wired to the key light only, [PostFX.js:129](src/viewer/PostFX.js)).

---

## 2. Specular model: lobes, roughness, F0, maps, specular occlusion

### Takeaway
Direct light uses two GGX lobes (0.75× / 1.3× roughness), but the shipped config sets `lobeMix: 1`, so in practice **only the tight 0.75× lobe is used**. Environment (indirect) specular is single-lobe at base roughness, ignores the skin `specular` scale (0.72) and the lobe settings. F0 is fixed at ≈ 0.028 (IOR 1.4) everywhere; the MetaHuman per-texel specular/cavity channel in the SRMF map is not used. Specular occlusion exists only through three's GTAO path, which is **disabled by the shipped config** (`ao: "ssgi"`).

### Cited Findings
- Dual lobe: `r0 = roughness × lobe0`, `r1 = roughness × lobe1` (clamped 0.03-1), two `BRDF_GGX` calls, `mix( spec1, spec0, lobeMix )`, then `× dotNL × lightColor × p.specular × cavity` — [SkinMaterial.js:105-113](src/viewer/materials/SkinMaterial.js). Defaults `lobe0 0.75, lobe1 1.3, lobeMix 0.71, specular 0.62` — [SkinMaterial.js:29-32](src/viewer/materials/SkinMaterial.js); header claims "Unreal defaults: 0.75x / 1.3x roughness, 0.85 mix" — [SkinMaterial.js:19-20](src/viewer/materials/SkinMaterial.js).
- **Shipped config: `"lobeMix": 1`** (100 % lobe0 → single tight lobe) and `"specular": 0.72` — [Settings/Default.json:41-42](Settings/Default.json).
- Specular uses the detail normal `N = normalView` (with the 1.92× normal scale), not a blurred one — [SkinMaterial.js:80, 106](src/viewer/materials/SkinMaterial.js).
- F0: `m.ior = 1.4; // F0 ≈ 0.028, Unreal skin specular 0.35` and `m.specularIntensity = 1` — [src/viewer/materials/CharacterMaterials.js:199-200](src/viewer/materials/CharacterMaterials.js). The glTF's own values are ignored (Pia.glb Head has `KHR_materials_specular.specularFactor 0.473`, `KHR_materials_ior 1.3` — measured with the scratchpad glTF reader).
- Fresnel for the diffuse energy split uses `F_Schlick( specularColorBlended, 1, V·H )`, diffuse × (1 − F) — [SkinMaterial.js:97-103](src/viewer/materials/SkinMaterial.js).
- Roughness: `roughnessNode = materialRoughness × roughnessNorm × roughnessMul + roughnessBias`, clamped 0.05-1 — [SkinMaterial.js:142-143](src/viewer/materials/SkinMaterial.js). `roughnessNorm = SKIN_ROUGHNESS_REF (0.6) / average map roughness`, average computed on skin texels of the roughness map's G channel — [SkinMaterial.js:47-56, 173-177](src/viewer/materials/SkinMaterial.js), [CharacterMaterials.js:34-67, 196-198](src/viewer/materials/CharacterMaterials.js). Config `roughnessMul 1.25`, `roughnessBias 0` — [Default.json:50-51](Settings/Default.json). So the average skin roughness is forced to 0.6 × 1.25 = **0.75**, and the effective tight lobe averages 0.75 × 0.75 ≈ **0.56**.
- Inherited indirect specular: `radiance × singleScattering + multiScattering × irradiance` with the material roughness — [PhysicalLightingModel.js:791-862](node_modules/three/src/nodes/functions/PhysicalLightingModel.js). `skinParams.specular`, `lobe0/1`, `lobeMix` are not referenced there (they only appear in `direct()`).
- Specular occlusion: three's `ambientOcclusion()` applies a Lagarde-style term `ao − (1 − (N·V + ao)^exp)` to indirect specular — [PhysicalLightingModel.js:871-895](node_modules/three/src/nodes/functions/PhysicalLightingModel.js). That needs `builder.context.ambientOcclusion`, which is fed by GTAO via `builtinAOContext` only when `settings.ao === 'gtao'` — [PostFX.js:130](src/viewer/PostFX.js). The skin material has no AO map (see §3) and sets `aoNode` only for the mouth bag — [SkinMaterial.js:159-169](src/viewer/materials/SkinMaterial.js).
- **Shipped config uses `"ao": "ssgi"`** — [Default.json:174](Settings/Default.json) (also `DEFAULTS.post.ao: 'ssgi'`, [src/viewer/defaults.js:15](src/viewer/defaults.js)), which overrides the quality preset's `gtao` ([Viewer.js:12-16, 129](src/viewer/Viewer.js); applied later by [Settings.js](src/viewer/Settings.js)). In SSGI mode no AO context is injected, so **skin has no specular occlusion** (eye sockets, nostrils, lip corners, ear folds keep full environment reflection).
- "cavity" in the skin shader means only the mouth-bag darkening texture, not a skin cavity map — [SkinMaterial.js:113, 155-169, 186-190](src/viewer/materials/SkinMaterial.js).

### Inferences
- With `lobeMix 1` the "dual lobe" is effectively off; skin loses the broad, soft sheen component that UE's dual specular adds (background: UE Subsurface Profile defaults are Roughness0 0.75, Roughness1 1.30, LobeMix 0.85 — not verified in this audit). The header's "0.85 mix" note vs the code default 0.71 and config 1.0 shows the value has drifted.
- Direct highlights are scaled by 0.72 but environment highlights are not, so the balance of key-light vs. soft-box reflections differs from what the panel suggests; with the PMREM soft boxes being the main "area light" reflections (see §4), the dual-lobe/specular controls have no effect on the most visible face reflections.
- Using the 1.92× detail normal for the tight lobe at ~0.56 roughness with point-like directional lights produces sparkly, noisy pore highlights (also amplified by the post sharpen pass, §5).
- A constant F0 of 0.028 is fine as an average, but MetaHuman skin varies specular per texel (lower in cavities/pores, lips different); without that channel the skin cannot show micro-cavity specular breakup.

### Gaps
- UE5 MetaHuman shader specifics (exact roughness ranges, specular channel usage, cavity usage) are not verified here; another researcher should source them.
- Did not check numerically how close 0.75 average roughness is to the UE MetaHuman material's effective roughness for the same character.

---

## 3. Textures used, colour spaces, missing / unused maps

### Takeaway
The skin uses only the four glTF PBR slots: base colour (sRGB), metallic-roughness (G = roughness, B = metalness), normal (linear, scaled ×1.92) and an optional AO slot that no export fills. The MetaHuman SRMF map's **R (specular) and A channels are ignored**, there is **no micro-normal, no cavity map, no AO map, no SSS/thickness mask, no wrinkle maps**. On the newest export (Formal M3) the head albedo is only 2048² while normal and SRMF are 8192². Three of the four models use baked "complete" head maps with lighting/AO baked into the albedo.

### Cited Findings (measured from the `.glb` JSON chunk and decoded images with read-only scratchpad scripts `gltfmat.mjs` / `texstats.py`)
- Material params copied from glTF: `map, color, normalMap, normalScale, roughnessMap, metalnessMap, roughness, metalness, aoMap, aoMapIntensity, side` — [CharacterMaterials.js:135-154](src/viewer/materials/CharacterMaterials.js). "emissive = base colour" hack is dropped — [CharacterMaterials.js:156-170](src/viewer/materials/CharacterMaterials.js).
- Colour spaces are whatever three's GLTFLoader assigns (base colour sRGB, data maps linear); the viewer does not override any `colorSpace` (grep for `colorSpace` in `src/` returns nothing). The CPU albedo-mean helper explicitly linearises sRGB — [CharacterMaterials.js:74-102](src/viewer/materials/CharacterMaterials.js).
- **Formal_M3_Full.glb** (Head and Body): baseColor `T_Head_BC` PNG **2048×2048**; metallicRoughness `T_Head_SRMF` PNG **8192×8192**; normal `T_Head_N_gl` PNG 8192×8192; no occlusion, no emissive; no `metallicFactor`/`roughnessFactor` (glTF default 1). SRMF channel stats (512² downsample): R mean 0.588 (p5 0.455, p95 0.714), G mean 0.652, **B = 0.000 everywhere**, A mean 0.759 (p5 0.549, p95 0.902). Body SRMF is similar (R 0.55, G 0.69, B 0, A 0.71).
  - Viewer reads G → roughness and B → metalness (= 0, good); **R (likely per-texel specular) and A (unknown; plausibly a cavity/flatness/SSS-type mask) are unused**.
  - `T_Head_BC` sRGB mean (0.618, 0.422, 0.326) ≈ linear (0.34, 0.15, 0.087) — a clean, fairly bright albedo, not a baked "complete" map.
- **Pia.glb** Head: `T_Head_C` (1024²) base colour, `T__roughness` (512², G = roughness mean 0.47, R and B = 1.0), `T_Head_N1` normal, emissive = same `T_Head_C` (dropped), `alphaMode MASK`, `metallicFactor 0`, `KHR_materials_specular 0.473`, `KHR_materials_ior 1.3` (overridden to 1.4 / 1.0 by the viewer).
- **Chinese_F_V1.glb / Firefighter_M.glb** Head: `*_Headbaked_fixed` (baked complete colour), `*_Headbaked_roughness`, `*_Headbaked_normal`, emissive = albedo; Chinese F has `roughnessFactor 1.4`.
- No `occlusionTexture` on any skin material in any of the four models ⇒ `aoMap` is always null; skin AO comes only from screen-space passes.
- Docs: "The head map is a baked 'complete' map with AO in it, so the albedo lift mostly undoes that double darkening" — [Studio.js:23-25](src/viewer/Studio.js); "Baked 'complete' head maps carry AO, so a gain > 1 compensates for double darkening" — [SkinMaterial.js:36-37](src/viewer/materials/SkinMaterial.js).
- Wrinkle maps: face-animation curves for wrinkle-map masks (`head_cm*_color_head_wm*`) "have no morph target" and are skipped — [claude/ARCHITECTURE.md:200-202](claude/ARCHITECTURE.md); [src/viewer/Character.js:457](src/viewer/Character.js). No wrinkle normal/albedo textures exist in the exports.
- Normal strength: `skinNormalStrength 1.92` — [src/viewer/defaults.js:13](src/viewer/defaults.js), [Default.json:21](Settings/Default.json); applied as `normalScale = base × k` on every skin material — [Character.js:387-398](src/viewer/Character.js).
- Anisotropy 8 on map/normal/roughness — [CharacterMaterials.js:322, 347-351](src/viewer/materials/CharacterMaterials.js).
- `README` notes 8K PNG normal/SRMF maps on Stephane (325 MB) — [claude/README.md:36-37](claude/README.md).

### Inferences
- The tuning (`albedoGain 2`) was made for baked "complete" maps (Chinese F, Firefighter, older Stephane), but the same shared config is applied to every character ([ARCHITECTURE.md:223-226](claude/ARCHITECTURE.md)), including Formal M3 whose `T_Head_BC` is a clean albedo. On Formal M3 that doubles an already-bright albedo (see §6).
- Albedo at 2048² vs normal/SRMF at 8192² means colour detail (freckles, capillaries, lip edges) is 4× softer than shading detail; with `contrast 1.29` the blurred albedo blotches are emphasised rather than real fine detail.
- Missing tiled micro-normal + cavity: at close range the skin shows only the baked 8K normal; UE MetaHumans add a tiling micro-normal and a cavity map that break up specular and give pore-scale specular occlusion (background knowledge, not verified here).
- The SRMF A channel is a candidate for a cavity/SSS mask; its role should be confirmed from the UE export script/material before use.

### Gaps
- The exact semantics of SRMF R and A channels (Specular / ? / Metal / "F"?) were not confirmed from the export script or UE material in this audit.
- Did not check whether `scripts/ue_export_*` could also export micro-normal / cavity / wrinkle / SSS-mask textures.
- Chinese F images use `EXT_texture_webp` and were not decoded for channel stats.

---

## 4. Lights, shadows, environment, contact shadows, AO

### Takeaway
Lighting is a procedural PMREM "soft box" environment plus 2-3 **DirectionalLights** (infinitely small sources, no rect/area or source-radius lights). One key light casts a 4096² **PCF** shadow with only **5 Vogel taps** and a very wide fixed penumbra (4 cm in the config), resolved by TRAA. Contact shadows are three's hard-edged screen-space shadows for the key light only, unblurred. The shipped config uses SSGI, whose AO multiplies the **whole lit image including direct light and speculars**.

### Cited Findings
- Active preset `portrait` ("Warm portrait"): env soft boxes `[35°,20°] 4×4 m warm ×6`, `[-70°,5°] ×0.9`, `[-140°,30°] 1.2×4 ×6`; direct lights: key `DirectionalLight 0xffe2c0 ×3.0, shadow` at [35°,20°], rim `0xffeedd ×2.2` at [-140°,30°]; `ambient (0.07,0.05,0.04)`, `envIntensity 0.8`, tone mapping `neutral`, backdrop `#4b3b33 → #130e0c` — [Studio.js:60-75](src/viewer/Studio.js). Config: `lightScale 1.25`, `environment 0.8`, `rotation −33` — [Default.json:4-15](Settings/Default.json).
- All direct lights are `THREE.DirectionalLight` — [Studio.js:233-251](src/viewer/Studio.js). three r186 ships `RectAreaLightNode` (listed in `node_modules/three/src/nodes/lighting/`) but it is unused.
- Environment: `buildEnvScene` renders a dark sphere room + emissive planes, baked with `pmrem.fromScene( envScene, 0.02, 0.1, 100, { size: 512 } )` — [Studio.js:122-149, 201-206](src/viewer/Studio.js).
- Shadows: `renderer.shadowMap.type = THREE.PCFShadowMap; // soft via shadow.radius` — [Viewer.js:58-59](src/viewer/Viewer.js); map 4096 (high/ultra) — [Viewer.js:12-16](src/viewer/Viewer.js); `bias −0.00015`, `normalBias 0.01` — [Studio.js:240-243](src/viewer/Studio.js); `shadow.radius = shadowSoftness × mapSize / (2r)` with ortho half-size `r = 1.15 × character radius` — [Studio.js:295-304](src/viewer/Studio.js). Config `shadowSoftness 0.04` m (preset default 0.012, `unreal` preset 0.025) — [Default.json:11](Settings/Default.json), [Studio.js:168, 218](src/viewer/Studio.js).
- three's `PCFShadowFilter` takes **5** `vogelDiskSample` taps scaled by `radius × texelSize` with a per-pixel rotation `phi` — [node_modules/three/src/nodes/lighting/ShadowFilterNode.js:48-79](node_modules/three/src/nodes/lighting/ShadowFilterNode.js).
- Contact shadows: `sss( depth, camera, keyLight )` with `maxDistance 0.06`, `thickness 0.012`, `shadowIntensity 0.85`, temporal filtering, fed as `builtinShadowContext` for the key light only — [PostFX.js:101-119, 129](src/viewer/PostFX.js). three's own docs on the node: "might have too hard edges ... Use a box, gaussian or hash blur to soften the edges" — [SSSNode.js:19-27](node_modules/three/examples/jsm/tsl/display/SSSNode.js); the viewer applies no blur.
- GTAO (when selected): half-res, temporal, radius 0.12, 16 samples, applied to indirect light only via `builtinAOContext` — [PostFX.js:81-88, 130](src/viewer/PostFX.js).
- SSGI (shipped default): `sliceCount 2, stepCount 10, radius 1.5`; composite `beauty = color.rgb × giAO + diffuseColor.rgb × gi.rgb` — [PostFX.js:137-153](src/viewer/PostFX.js). `diffuseColor` MRT is stored as `UnsignedByteType` — [PostFX.js:93-94](src/viewer/PostFX.js). Docs describe SSGI as the "Ultra" option — [ARCHITECTURE.md:16](claude/ARCHITECTURE.md), but config forces it at quality High — [Default.json:3, 174](Settings/Default.json).
- Floor shadow is 0 in config — [Default.json:12](Settings/Default.json).

### Inferences
- Directional lights give point-sharp specular highlights and a hard-in-principle terminator; UE MetaHuman lighting rigs use rect lights / source radius, giving broad highlight shapes and soft shadows that SSS then diffuses. Here the only area-shaped reflections come from the low-res (512) PMREM, which is pre-filtered and doesn't cast shadows.
- A 4 cm uniform penumbra (≈ 0.04 × 4096 / 2.3 ≈ 70 texels if the character radius is ~1 m — estimate, radius not measured) sampled with 5 taps is very noisy per frame and relies on TRAA; it is also uniform (no contact hardening), so nose/eyelid shadows look equally blurry as the shadow on the neck, and the penumbra is grey (no SSS tint).
- SSGI's `color × giAO` darkens **direct** light and **specular** too (not physically: AO should affect only indirect light). This greys/darkens creases and removes highlights in nasolabial folds and eye corners, giving a dirty look; and in this mode the specular-occlusion path (§2) is off. `diffuseColor` in 8-bit linear may band in dark albedo regions.
- Unblurred, hard screen-space contact shadows at 0.85 intensity on skin create sharp dark lines (e.g. under hair, eyelids) that real skin would soften via SSS.

### Gaps
- Not measured: the actual character radius per model (affects the effective PCF radius) and SSGI noise level.
- Did not check whether DoF/TRAA settings change the perceived shadow noise in stills (screenshot path runs 12 TRAA frames, [Viewer.js:329-342](src/viewer/Viewer.js)).

---

## 5. Post: tone mapping, exposure, colour grading, AA

### Takeaway
Default tone mapping is **Khronos PBR Neutral** at exposure 1.01, not a filmic curve; AgX and ACES are available. After tone mapping the image is sharpened (0.25), graded (saturation / hue / contrast, all neutral in config), vignetted and grained (0.024). TRAA is the only AA (MSAA off). Bloom 0.06.

### Cited Findings
- Tone mapping options: `agx` (AgX), `aces` (ACESFilmic), `neutral` (Khronos Neutral) — [Viewer.js:19-23](src/viewer/Viewer.js); renderer default `NeutralToneMapping`, exposure 1.0, `antialias: false` — [Viewer.js:53-57](src/viewer/Viewer.js). Config `toneMapping "neutral"`, `exposure 1.01` — [Default.json:9-10](Settings/Default.json). The `unreal` preset also chose Neutral with exposure 1.85, matched by pixel stats against a UE frame — [Studio.js:15-26](src/viewer/Studio.js).
- Frame graph: pre-pass → GTAO / contact shadows → scene pass → [SSGI] → + bloom → TRAA → [DoF] → `renderOutput` (tone map + sRGB) → sharpen → saturation / hue / contrast → vignette → grain — [PostFX.js:15-23, 121-201](src/viewer/PostFX.js).
- Bloom `bloom( color, 0.06, 0.35, 0.9 )` — [PostFX.js:155-165](src/viewer/PostFX.js), [Default.json:183](Settings/Default.json).
- Sharpen after tone mapping, `sharpness 0.25` — [PostFX.js:179-180](src/viewer/PostFX.js), [Default.json:178, 188](Settings/Default.json).
- Grade: global `saturation 1`, `hue 0`, `contrast 1` (neutral) — [Default.json:189-191](Settings/Default.json), [PostFX.js:184-185](src/viewer/PostFX.js). Grain 0.024, vignette 0.28 — [Default.json:185, 184](Settings/Default.json).
- TRAA resolves all alpha-hashed surfaces; it is always on — [PostFX.js:167-170](src/viewer/PostFX.js), [ARCHITECTURE.md:20-21](claude/ARCHITECTURE.md).
- Pixel ratio High = 2 — [Viewer.js:15](src/viewer/Viewer.js).

### Inferences
- Khronos Neutral is designed to keep base-colour hues faithful (product viewing); it has a hard-ish shoulder and no filmic toe/desaturation of highlights. Combined with a doubled albedo it renders bright skin as saturated orange-pink with little highlight roll-off, unlike UE's default filmic (ACES-based) curve (background knowledge; UE's curve not verified here). AgX would desaturate highlights more; ACES would add contrast and a hue shift.
- Post sharpening on top of the 1.92× normals and single tight lobe accentuates pore noise and TRAA-resolved shadow noise, reading as "crunchy" CG skin.
- Grain/vignette are cosmetic and not causes.

### Gaps
- No side-by-side histogram vs a UE frame was made for the *portrait* preset (only the `unreal` preset comments document such a comparison).

---

## 6. Suspicious settings, known limitations, and concrete suspected causes

### Takeaway
The most likely causes of the "worse than UE" look, in rough order of impact: (1) no real subsurface diffusion — SSS limited to a near-inert wrap and normal blend, nothing on shadows or IBL; (2) over-bright, over-contrasted albedo (`albedoGain 2`, `contrast 1.29`) applied to every character including the clean-albedo Formal M3; (3) dual lobe disabled (`lobeMix 1`) and indirect specular un-tuned, with no specular occlusion in SSGI mode; (4) 1.92× normal strength feeding the specular lobe; (5) small-source directional lights + wide, 5-tap, uniform PCF penumbra and hard contact shadows; (6) SSGI AO darkening direct light/specular; (7) missing MetaHuman maps (specular/cavity channel, micro normal, wrinkle maps, low-res albedo); (8) Neutral tone mapping + post sharpen.

### Cited Findings (each suspected cause with file:line)
1. **No diffusion; wrap almost inert.** [SkinMaterial.js:83-95](src/viewer/materials/SkinMaterial.js) (double `div( wrap + 1 )` at lines 89 and 93), wrap values [Default.json:29-33](Settings/Default.json); only `direct()` overridden [SkinMaterial.js:74-125](src/viewer/materials/SkinMaterial.js); `sss` is screen-space *shadows* [PostFX.js:9, 109](src/viewer/PostFX.js).
2. **`albedoGain: 2`** — [Default.json:52](Settings/Default.json) (code default 1.0, [SkinMaterial.js:40](src/viewer/materials/SkinMaterial.js)); justified only for baked "complete" maps [SkinMaterial.js:36-37](src/viewer/materials/SkinMaterial.js), [Studio.js:23-25](src/viewer/Studio.js), but applied to all characters [ARCHITECTURE.md:223-226](claude/ARCHITECTURE.md). For Formal M3 `T_Head_BC` (linear mean ≈ 0.34/0.15/0.087) this gives ≈ 0.68/0.30/0.17 (luminance ≈ 0.37) before lighting (computed from measured texture stats).
3. **`contrast: 1.29`** in log space around the albedo mean — [Default.json:54](Settings/Default.json), [SkinMaterial.js:145-151](src/viewer/materials/SkinMaterial.js): exaggerates blotches/redness variation (e.g. a p95-red texel 0.44 linear → 0.47 → ×2 ≈ 0.95, close to clipping).
4. **`lobeMix: 1`** — [Default.json:41](Settings/Default.json) vs code default 0.71 [SkinMaterial.js:31](src/viewer/materials/SkinMaterial.js) and the header's "0.85" [SkinMaterial.js:19-20](src/viewer/materials/SkinMaterial.js): second (broad) lobe disabled.
5. **`roughnessMul: 1.25`** on maps normalised to 0.6 — [Default.json:50](Settings/Default.json), [SkinMaterial.js:56, 143](src/viewer/materials/SkinMaterial.js): average 0.75 (tight lobe ≈ 0.56); per-character normalisation also discards the authored absolute roughness level [CharacterMaterials.js:196-198](src/viewer/materials/CharacterMaterials.js). Together with `specular 0.72` [Default.json:42](Settings/Default.json) this gives a dull, uniform sheen rather than UE's oily T-zone vs matte cheek contrast.
6. **Indirect specular ignores skin controls; no specular occlusion in SSGI mode** — inherited path [PhysicalLightingModel.js:791-895](node_modules/three/src/nodes/functions/PhysicalLightingModel.js); AO context only for GTAO [PostFX.js:130](src/viewer/PostFX.js); config `ao: "ssgi"` [Default.json:174](Settings/Default.json), [defaults.js:15](src/viewer/defaults.js).
7. **SSGI AO multiplies direct + specular** — [PostFX.js:151](src/viewer/PostFX.js).
8. **Normal strength 1.92×** — [defaults.js:13](src/viewer/defaults.js), [Default.json:21](Settings/Default.json), [Character.js:387-398](src/viewer/Character.js); specular uses the full detail normal [SkinMaterial.js:106-110](src/viewer/materials/SkinMaterial.js); env diffuse too (inherited).
9. **Directional (point-like) lights only; no area lights** — [Studio.js:233-251](src/viewer/Studio.js), [Studio.js:60-75](src/viewer/Studio.js).
10. **Wide uniform 5-tap PCF penumbra (4 cm)** — [Default.json:11](Settings/Default.json), [Studio.js:303](src/viewer/Studio.js), [Viewer.js:59](src/viewer/Viewer.js), [ShadowFilterNode.js:48-79](node_modules/three/src/nodes/lighting/ShadowFilterNode.js).
11. **Hard, unblurred contact shadows at 0.85** — [PostFX.js:109-113, 129](src/viewer/PostFX.js); [SSSNode.js:19-27](node_modules/three/examples/jsm/tsl/display/SSSNode.js).
12. **Back-scatter with no thickness** — [SkinMaterial.js:115-121](src/viewer/materials/SkinMaterial.js).
13. **Unused / missing maps:** SRMF R & A channels unused, no micro-normal, cavity, AO, SSS mask, wrinkle maps; Formal M3 albedo 2048² vs 8192² normal/SRMF (measured); wrinkle-mask curves skipped [ARCHITECTURE.md:200-202](claude/ARCHITECTURE.md); glTF specular/IOR overridden [CharacterMaterials.js:199-200](src/viewer/materials/CharacterMaterials.js).
14. **Neutral tone mapping + post sharpen 0.25** — [Default.json:10](Settings/Default.json), [Viewer.js:19-23, 56](src/viewer/Viewer.js), [PostFX.js:179-180](src/viewer/PostFX.js), [Default.json:188](Settings/Default.json).
15. **Mouth-bag "cavity" is the only skin AO/cavity term** — [SkinMaterial.js:159-169](src/viewer/materials/SkinMaterial.js).
- Known limitations / to-dos in docs: none concern skin; [claude/NOTES.md:312-327](claude/NOTES.md) lists only hair/eyebrow limits and hair to-dos. The only skin-related doc notes are the baked-AO albedo-gain rationale and the shared-roughness normalisation ([ARCHITECTURE.md:227-228](claude/ARCHITECTURE.md)).

### Inferences
- What exists vs UE5 MetaHuman, as a checklist (UE side = background knowledge, not verified here):
  - Subsurface Profile / Burley screen-space diffusion: **missing** (BRDF-only approximation).
  - Dual specular lobes: **implemented for direct light but disabled by config**; absent for IBL.
  - Micro normals: **missing**. Cavity map: **missing** (SRMF channels unused). Wrinkle maps: **missing**.
  - Transmission: **crude back-scatter, no thickness/shadow-based transmission**.
  - Specular occlusion: **present only with GTAO; off in shipped config**.
  - Filmic tone mapping: **available (AgX/ACES) but Neutral is used**.
  - Area lights: **missing** (directional + PMREM soft boxes only).
  - Contact shadows: **present (key light), hard-edged**.
  - TRAA: **present**.
- Quick wins implied by the audit (no code changed): `ao: "gtao"`; `lobeMix ≈ 0.85`; `albedoGain` ≈ 1 for clean-albedo characters (per-character, or detect baked maps); `contrast` ≈ 1; `skinNormalStrength` ≈ 1; smaller `shadowSoftness`; try AgX/ACES; sharpen off. Structural work: screen-space (separable Burley/Jimenez) diffuse blur of a diffuse-only MRT, skin-aware SSS on indirect, blurred/tinted contact shadows, use SRMF R/A, micro-normal + cavity, rect-area or source-radius lights.

### Gaps
- No rendered A/B screenshots against UE were taken in this audit (read-only constraint, no preview run).
- The wrap-double-division may be intentional "energy normalisation"; the docs don't explain it.
- Panel slider mappings (e.g. "Scatter 0.25" → wrap vec3, "Softness 0.84" → normalBlur) were not traced in `src/ui/Panel.js`.
