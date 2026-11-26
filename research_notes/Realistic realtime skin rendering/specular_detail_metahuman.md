# Skin specular, surface detail and the MetaHuman skin material (UE5)

Scope: dual-lobe specular, F0, micro-normal detail and its filtering, specular occlusion, the skin/eye interface, peach fuzz, albedo calibration, and what the MetaHuman face material actually uses. The target is a three.js r186 WebGPU/TSL skin shader.

Research budget note: about 17 tool calls. Several primary PDFs (Frostbite course notes, Jimenez/Activision slides, physicallybased.info, the UE4 skin page) could not be fetched or were truncated. Anything that comes from background knowledge rather than a fetched source is listed under **Inferences** and marked "(unverified this session)". It is never presented as a cited finding.

---

## 1. Dual-lobe specular and F0 for skin

### Takeaway
UE's Subsurface Profile uses two GGX lobes. Roughness 0 (the soft/broad lobe, a multiplier on material roughness) defaults to 0.75, Roughness 1 (the tight lobe) defaults to 1.30, and Lobe Mix defaults to 0.85. These defaults are confirmed in the UE 4.27/5.0 Python API. Skin F0 is about 0.028 (IOR 1.4), which UE expresses as Specular 0.35 on its 0–1 → 0–0.08 scale.

### Cited Findings
- `SubsurfaceProfileStruct` constructor defaults in the UE 5.0 Python API are `roughness0=0.75, roughness1=1.3, lobe_mix=0.85`. UE 4.27 shows the same roughness defaults. — [UE 5.0 Python API](https://docs.unrealengine.com/5.0/en-US/PythonAPI/class/SubsurfaceProfileStruct.html); [UE 4.27 Python API](https://docs.unrealengine.com/4.27/en-US/PythonAPI/class/SubsurfaceProfileStruct.html)
- From UE 5.1 the Python signature shows `roughness0: float = 0.0`, and `lobe_mix` is listed as read-only with no default. That is a docs/binding change, so 5.1+ defaults cannot be confirmed from the docs. The fields still exist in `Engine/SubsurfaceProfile.h`. — [UE 5.1 Python API](https://docs.unrealengine.com/5.1/en-US/PythonAPI/class/SubsurfaceProfileStruct.html); [FSubsurfaceProfileStruct C++ API](https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Engine/FSubsurfaceProfileStruct)
- UE docs: Roughness 0 "Controls the softer lobe's roughness", Roughness 1 "Controls the tighter lobe's roughness", and Lobe Mix combines the two lobes to give fine micro-frequency detail in skin. — [Subsurface Profile Shading Model (UE5 docs)](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- The UE Subsurface Profile shading model uses Lambert diffuse plus GGX specular with no Metallic input. Specular is separated from the blurred SSS lighting so highlights stay crisp; blurring before removing specular made them look "dull and stretched". — [Subsurface Profile Shading Model](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- Other numbers on that page: visible scatter distance for light skin is about 1.2 cm, a scene allows at most 255 SSS profiles, and `r.SSS.Checkerboard` defaults to 2 (auto). — [same](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- Epic's skin guide sets Specular to **0.35**, "derived from measured real-world Specular values". Roughness starts at "around 0.4" and depends on scale/distance, age and wetness. — [Creating Human Skin in Unreal Engine](https://dev.epicgames.com/documentation/unreal-engine/creating-human-skin-in-unreal-engine)
- Filament's reflectance table lists Skin at reflectance 2.8%, IOR 1.4, linear "reflectance" parameter 0.42. Its remap is F0 = 0.16·reflectance², and from IOR ((1.4−1)/(1.4+1))² ≈ 0.028. Filament's 0.35 is water (2%), not skin. — [Filament docs §4.8.2](https://google.github.io/filament/main/filament.html)
- The Unity HDRP Diffusion Profile also has dual-lobe controls. Its Lobe Mix default is 0.5. This is a different engine and given for comparison only. — [Unity HDRP Diffusion Profile](https://docs.unity3d.com/Packages/com.unity.render-pipelines.high-definition@15.0/manual/Diffusion-Profile.html)
- The Jimenez / von der Pahlen (Activision) "Next-Generation Character Rendering" slides include a "Two Lobes Rendering (ICT Reference)" section and a "Skin Gloss Map" slide. The extracted text did not include the numeric lobe values. — [Scribd copy of slides](https://www.scribd.com/document/438787655/Next-Gen-Character-Rendering)
- A capture patent describes a skin specular model as a linear combination of two Blinn-Phong lobes with exponents 12 and 48. This is not the Activision source. — [USPTO patent 12086927](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12086927)

### Inferences
- Mapping UE to TSL: UE Specular `S` maps to F0 = 0.08·S, so 0.35 gives F0 0.028. This matches IOR 1.4 and Filament. Use F0 = 0.028 achromatic. In three.js `MeshPhysicalMaterial` terms that is `ior = 1.4`, `specularIntensity = 1`, `specularColor = white`. The UE 0.08·S convention is (unverified this session) but well known, and its result matches the cited numbers.
- In UE (unverified this session, from engine shader knowledge), the dual lobe is computed as `lerp(Spec(r·Roughness0), Spec(r·Roughness1), LobeMix)`, each lobe a full GGX/Smith/Schlick evaluation with roughness clamped. **Lobe Mix weights the second lobe (Roughness 1).** With the defaults, 85% of the energy goes to the lobe whose roughness is 1.3× the material roughness and 15% to the 0.75× lobe. Note that this contradicts the UE doc text calling Roughness 1 the "tighter" lobe. With multipliers 0.75/1.30, lobe 0 is numerically the sharper one. Verify against `ShadingModels.ush` (`DualSpecularGGX`) / `SubsurfaceProfileCommon.ush` before hard-coding which lobe Lobe Mix weights.
- Practical recipe for this viewer: material roughness R from the map (about 0.35–0.55 on the face), lobeA = GGX(R·0.75), lobeB = GGX(R·1.30), spec = mix(lobeA, lobeB, 0.85), one shared Fresnel with F0 0.028. Both lobes can share the same prefiltered env lookup at their respective roughnesses (two `textureLod` samples) for IBL.
- Kelemen/Szirmay-Kalos (used by d'Eon & Luebke GPU Gems 3, ch. 14) is a cheaper Beckmann-based alternative (unverified this session). For matching UE, GGX dual lobe is the right target.

### Gaps
- Could not fetch exact Activision/Jimenez two-lobe numbers (roughness pair and mix) or d'Eon & Luebke's Kelemen parameters. The PDFs were not retrieved.
- Defaults in UE 5.1–5.6 not confirmed from docs. MetaHuman's own SSS profile asset values (e.g. its `SP_` profile asset) were not found in any public source. Check in the editor via the Unreal MCP, or read `SubsurfaceProfile.h`.

---

## 2. The MetaHuman skin material graph (UE5 MetaHuman Creator / 5.6 era)

### Takeaway
Post-assembly MetaHumans use baked material instances `MI_Face_Skin_Baked_LODn`. The texture set is Basecolor, a packed **SRMF** (Specular, Roughness, Metallic, Fuzz), Normal, Normal-LOD, Scatter, and animated (wrinkle/blood-flow) **delta** maps. A tiling "Micro Skin Detail" normal is switched on at LOD0 only. Epic's public docs do not publish parameter names or values for the micro-normal tiling/strength or cavity usage.

### Cited Findings
- Face instances are `MI_Face_Skin_Baked_LOD0…LODn`, plus `MI_EyeL_Baked` / `MI_EyeR_Baked`, `MI_Teeth_Baked` and `MI_Body_Baked`. The body uses the same parent and base texture set as the face, with features like animated maps switched off. Quality toggles live in the `MF_skin_scalability` node of the parent graph. — [MetaHuman Materials and Textures](https://dev.epicgames.com/documentation/metahuman/metahuman-materials-and-textures?lang=en-US)
- Baked face textures: **Basecolor Baked** (skin, accents, make-up, freckles), **SRMF Baked** (Specular, Roughness, Metallic, Fuzz packed), **Normal Baked**, **Normal LOD Baked** (256×256 for distant LODs), **Scatter Baked** (512×512), **Basecolor Animated Delta** (512×512), **Normal Animated Delta** (1K). Animated maps store only the difference from the base maps. Teeth use SRM, which has no Fuzz channel. — [same](https://dev.epicgames.com/documentation/metahuman/metahuman-materials-and-textures?lang=en-US)
- Face instance parameters allow "global adjustments" to BaseColor, Specular, Roughness, Scatter and Normal. — [same](https://dev.epicgames.com/documentation/metahuman/metahuman-materials-and-textures?lang=en-US)
- LOD ladder:
  - LOD0: full quality.
  - LOD1: **Micro Skin Detail normals disabled**.
  - LOD2: Animated Maps disabled, and **AO applied to base color to fake shadowing**.
  - LOD3: baked normal approximates the LOD0 mesh normals.
  - LOD4–7: `UseSimpleShading`, a Default Lit approximation.

  Scalability: Medium and Low disable SSS and animated maps. — [same](https://dev.epicgames.com/documentation/metahuman/metahuman-materials-and-textures?lang=en-US)
- Export pipelines: UE Cine "bakes normal and specular maps up to 8K". UE Optimized caps textures at 2K. — [same](https://dev.epicgames.com/documentation/metahuman/metahuman-materials-and-textures?lang=en-US)
- A forum answer locates the micro-detail controls in the body MI under "000 - Features" → "120 - Micro Skin Details" (`MI_Body_baked_VT`). — [UE forum: metahuman texture missing detail](https://forums.unrealengine.com/t/metahuman-texture-missing-detail/2735670)
- The MetaHuman Creator texture overrides cover base color, normal, **cavity** and animated maps. The Roughness control "adjusts the specular roughness". — [Skin Material Tools](https://dev.epicgames.com/documentation/metahuman/skin-material-tools) (from search summary; page body didn't render on fetch)
- The stylized-character guide mentions turning off the tiling micronormals for a softer look, which confirms a tiling micro-normal exists in the graph. — [MetaHuman Stylized Character – Texture and Material Editing](https://dev.epicgames.com/documentation/metahuman/metahuman-stylized-character-texture-and-material-editing)
- Epic's general skin guide: put wrinkles in the face normal and pores in a **tiling** texture, with tiling = TexCoord × scalar parameter. Blend with `BlendAngleCorrectedNormals` (RNM). Fade detail by adding to the detail normal's Z and renormalizing. "The detail Normal map causes the roughness to go up in the distance", so compensate roughness. The roughness map should match the normal map resolution. — [Creating Human Skin in Unreal Engine](https://dev.epicgames.com/documentation/unreal-engine/creating-human-skin-in-unreal-engine)
- For comparison, Reallusion CC4's micro-normal tiling default is 20 on the head (≈42 body in CC5): "the higher the value… the more grainy". This is another product. — [CC4 Micro Normal](https://manual.reallusion.com/Character-Creator-4/Content/ENU/4.0/15_Digital_Human_Shader/Head/Micro_Normal.htm); [CC5 Micro Normal](https://manual.reallusion.com/Character-Creator-5/Content/ENU/5.0/15_Digital_Human_Shader/Skin/Micro_Normal.htm)
- Third-party (non-Epic) guidance suggests roughness of about 0.4 and specular 0.3–0.5 for MetaHumans. Low authority. — [yelzkizi guide](https://yelzkizi.org/make-metahumans-look-realistic/)

### Inferences
- **What glTF/FBX export loses:** glTF `metallicRoughness` only carries R (roughness) and B (metallic) in its ORM texture. The **Specular channel of SRMF** (spatial specular/cavity), **Fuzz**, Scatter, the animated wrinkle/blood-flow deltas, the tiling micro-normal, the dual-lobe SSS profile and Specular 0.35 all have no slot. Reconstruct as follows:
  1. If the raw SRMF PNG is available, sample it directly. Use R = specular scale (multiply F0 by it), which acts as a cavity mask in crevices. Use G = roughness and A = fuzz.
  2. Otherwise derive a cavity mask from the normal map (high-pass of the normal Z, or curvature from the normal's derivatives). Use it to scale F0 down (e.g. ×0.3–1.0) and roughness up in pores/creases.
  3. Add a tiling micro-normal at about 20–60 repeats across the face UV.
  4. Apply the dual lobe 0.75/1.30/0.85.

  (Channel order R=S, G=R, B=M, A=F is inferred from the "SRMF" name and not verified.)
- Because SRMF bakes a spatially varying Specular, MetaHuman specular is **not** a constant 0.35. Expect roughly 0.35 on open skin with lower values in cavities/pores and around the lips/eyes. Exact values are a gap.

### Gaps
- No public source gives the MetaHuman micro-normal texture name (often seen as `T_SkinMicroNormal` in projects, unverified), its tiling value or its strength. The same goes for per-region roughness multipliers and the master material name (`M_SkinCombined`/`M_Head` variants are unverified). The direct route is to inspect `MI_Face_Skin_Baked_LOD0` in the local UE editor with the Unreal MCP tools available in this environment (`get_material_parameters`).
- Wrinkle-map blending scheme (RGBA region masks driven by curves) is not documented in the fetched pages.

---

## 3. Micro-normal blending and specular anti-aliasing

### Takeaway
Blend pore detail with Reoriented Normal Mapping (UE's `BlendAngleCorrectedNormals`). Fade detail with distance and increase roughness to compensate. Kill sparkle by adding the normal-map variance or screen-space normal variance into α² (Toksvig / Kaplanyan-style).

### Cited Findings
- UE uses `BlendAngleCorrectedNormals` (RNM) for skin detail normals, notes roughness should rise with distance as the detail averages out, and fades detail by biasing Z and normalizing. — [Creating Human Skin](https://dev.epicgames.com/documentation/unreal-engine/creating-human-skin-in-unreal-engine)
- Kaplanyan, Hill, Patney & Lefohn (HPG 2016) filter the NDF over the pixel footprint projected into the slope domain. The method is GPU-friendly, temporally stable, and works with deferred shading and normal maps. — [NVIDIA: Filtering Distributions of Normals for Shading Antialiasing](https://research.nvidia.com/publication/2016-06_filtering-distributions-normals-shading-antialiasing.md); [paper PDF](https://research.nvidia.com/sites/default/files/pubs/2016-06_Filtering-Distributions-of/NDFFiltering.pdf)
- GDC 2016 slides credit Toksvig with fitting a Gaussian to the spread of normals to adjust specular power. A factor of 2 appears in the roughness covariance because roughness is a scaled std-dev. — [Kaplanyan GDC 2016 specular AA](https://developer.download.nvidia.com/gameworks/events/GDC2016/akaplanyan_specular_aa.pdf)
- Tokuyoshi & Kaplanyan (JCGT 2021) cover projected-space NDF filtering with a Beckmann assumption and an anisotropic Gaussian slope-domain kernel. — [JCGT 10(2):2](https://www.jcgt.org/published/0010/02/02/paper-lowres.pdf)
- The Filament spec-AA section is a TODO placeholder. — [Filament](https://google.github.io/filament/main/filament.html)

### Inferences (standard formulas, unverified this session)
- RNM (Barré-Brisebois & Hill 2012). `t`, `u` are tangent-space normals in [-1,1]. Compute `t.z += 1; u.xy *= -1; n = t*dot(t,u)/t.z - u`, then normalize. Whiteout is a cheaper alternative: `n = normalize(vec3(t.xy+u.xy, t.z*u.z))`.
- Geometric spec AA (Kaplanyan/Tokuyoshi variant used in Filament source and UE's `NormalCurvatureToRoughness`). Compute `du = dFdx(N), dv = dFdy(N)`, then `variance = σ²·(dot(du,du)+dot(dv,dv))` with σ² ≈ 0.25, `kernel = min(2·variance, κ)` with κ ≈ 0.18, and `α² = clamp(α² + kernel, 0, 1)`. In TSL use `dFdx`/`dFdy` on the final per-pixel normal.
- Toksvig from mipped normal length: `|n̄|` from the mipped (unnormalized) normal map gives `σ² = (1−|n̄|)/|n̄|`, and `α² += σ²`. This needs the micro-normal mips to be generated without renormalization. It is cheap and also handles the "roughness up in the distance" effect UE describes.
- LEAN/vMF are heavier and not needed here.

### Gaps
- The exact σ²/κ constants were not confirmed from a fetched source. The fetched portion of Filament omitted them.

---

## 4. Specular occlusion and horizon occlusion

### Takeaway
Use Lagarde's AO→specular-occlusion approximation on IBL specular and Russell's horizon fade for normal-mapped reflections. Multiply the micro-cavity (SRMF specular / derived cavity) into F0 or specular. GTSO (Jimenez) is the accurate version if bent normals/cones are available.

### Cited Findings
- Filament Listing 38 (Lagarde): `computeSpecularAO(NoV, ao, roughness) = clamp(pow(NoV + ao, exp2(-16.0*roughness - 1.0)) - 1.0 + ao, 0, 1)`. Rough surfaces get the diffuse AO unmodified. Smooth ones get less occlusion at normal incidence and more at grazing angles. — [Filament §5.6](https://google.github.io/filament/main/filament.html)
- Filament also derives f90 from F0 to occlude pre-baked specular: `f90 = clamp(50.0 * f0.g, 0, 1)`. Since 50 × 0.028 = 1.4, skin gets f90 = 1, so this only matters inside cavities where F0 is scaled down. — [Filament](https://google.github.io/filament/main/filament.html)
- Horizon specular occlusion (Russell): `horizon = min(1 + dot(r, n), 1); indirectSpecular *= horizon*horizon`. Here `n` is the geometric (vertex) normal and `r` is the reflection computed with the normal-mapped normal. — [Filament Listing 39](https://google.github.io/filament/main/filament.html)
- Lagarde & de Rousiers, "Moving Frostbite to PBR 3.0" (SIGGRAPH 2014), is the original source of the spec-occlusion approximation (the course notes were not text-fetched). — [course notes PDF mirror](https://cgvr.informatik.uni-bremen.de/teaching/cg_literatur/Moving%20Frostbite%20to%20Physically%20Based%20Rendering%203.0,%202014,%20Sebastien%20Lagarde.pdf)
- Jimenez et al., "Practical Realtime Strategies for Accurate Indirect Occlusion" (GTAO), introduces GTSO, a ground-truth specular occlusion for arbitrary specular materials that is symmetric to AO. — [Activision PDF](https://www.activision.com/cdn/research/Practical_Real_Time_Strategies_for_Accurate_Indirect_Occlusion_NEW%20VERSION_COLOR.pdf); [iryoku.com PDF](https://www.iryoku.com/downloads/Practical-Realtime-Strategies-for-Accurate-Indirect-Occlusion.pdf)
- Unity HDRP (code by Lagarde) defaults to "AO with Tri-ace trick" for specular occlusion and uses a bent-normal cone intersection when bent normals exist. — [Unity SRP commit](https://plastichub.unity.cn/unity-tech-cn/ScriptableRenderPipeline/commit/23bcdad7-0eeb-44a0-b536-7969effbe443)
- MetaHuman LOD2+ applies AO to base color to fake shadowing. — [MetaHuman Materials and Textures](https://dev.epicgames.com/documentation/metahuman/metahuman-materials-and-textures?lang=en-US)

### Inferences
- The Frostbite notes give the same formula as Filament's Listing 38 (unverified wording). Apply it to **indirect** specular only. Direct lights rely on shadows plus cavity × F0.
- Use the cavity/micro-occlusion for both diffuse and specular. For diffuse, multiply a softened cavity (pow ~0.5) since SSS fills crevices. For specular, multiply fully, plus horizon fade per lobe.

### Gaps
- UE's exact skin specular-occlusion path (e.g. whether SRMF.S acts as cavity in `M_Skin`) is not documented publicly.

---

## 5. Skin–eye interface (Eye Occlusion, Tearline/Lacrimal fluid, lashes)

### Takeaway
MetaHumans use separate translucent shell meshes: an **eye occlusion** (eyeshell) layer that darkens and blurs the eye-skin contact, and a **tearline / lacrimal fluid** mesh along the lid margin. Their translucent/custom materials routinely break or disappear in DCC/Omniverse/third-party exports. Expect to re-author them in three.js rather than rely on glTF.

### Cited Findings
- The eye occlusion mesh sits in front of the eyeballs. When exported (Omniverse), `M_Eye_Occlusion_Inst` failed to stay transparent and rendered red, white or black, until fixed in Omniverse Create 103.2. — [NVIDIA forum](https://forums.developer.nvidia.com/t/problem-with-importing-metahumans/181990)
- UE 5.6 preview assembly bug: the left eye had the eyeshell material, and the right eye and teeth had the "lacrimal fluid" material. This confirms the material names: eyeshell = eye occlusion, lacrimal fluid = tearline. — [UE forum 5.6 wrong materials](https://forums.unrealengine.com/t/ue5-6-preview-metahuman-creator-assembled-metahuman-has-wrong-materials-assigned/2532947)
- Reports of MetaHuman 5.6 exports with black eyes or missing eyes at LOD0. — [UE forum black eyes 5.6](https://forums.unrealengine.com/t/metahuman-black-eyes-problems-metahuman-creator-export-in-unreal-5-6/2649989); [UE forum 5.6 export looks horrible](https://forums.unrealengine.com/t/created-a-metahuman-in-5-6-looks-great-while-editing-but-horrible-when-exported/2544330/7)
- In the analogous Reallusion pipeline, exports produced no tearline and eye_occlusion meshes at all. — [Reallusion forum](https://forum.reallusion.com/PrintTopic518661.aspx)

### Inferences
- glTF will carry the eyeshell/tearline **geometry** if they are part of the exported skeletal mesh, but not their behaviour. In UE the eye occlusion is a translucent, depth-offset, vertex-color/UV-masked darkening (multiply) material. In three.js, recreate it as:
  - a multiply/alpha-blended shell drawing a soft dark gradient (strongest at the upper lid / inner corner, ~0.3–0.6 darkening);
  - a thin additive/specular wet strip with high F0 (water F0 0.02) and low roughness (~0.05–0.1) for the tearline;
  - a caruncle/lid-margin redness tint in the skin base color.

  Magnitudes are artistic and unverified.
- Eyelash shadow: hair-card lashes need shadow casting onto the eyeball. Otherwise add a shadow term in the eye-occlusion shell.
- Check the local `Models/*.glb` for meshes named like `EyeShell`/`eyeshell_lod0`, `cartilage`/`lacrimal`/`tearline`, or `eyeEdge`. This is the quickest way to confirm what came through.

### Gaps
- Epic's MetaHuman docs pages fetched don't describe the eye occlusion / tearline material parameters. No authoritative statement on glTF export behaviour was found.

---

## 6. Peach fuzz / vellus hair and sheen rim

### Takeaway
MetaHumans store a **Fuzz** mask in the SRMF texture's 4th channel, so fuzz is an explicit, spatially masked term. In a TSL shader, the natural analogue is a Charlie-sheen lobe weighted by the fuzz mask.

### Cited Findings
- SRMF = Specular, Roughness, Metallic, **Fuzz**. Teeth use SRM, which has no fuzz. — [MetaHuman Materials and Textures](https://dev.epicgames.com/documentation/metahuman/metahuman-materials-and-textures?lang=en-US)
- Charlie sheen NDF (Estevez & Kulla 2017) in Filament: `D = (2 + 1/α)·sin(θh)^(1/α) / (2π)`, with sin²h floored at 0.0078125 for fp16. Paired with the Neubelt visibility `V = 1/(4(NoL + NoV − NoL·NoV))`. — [Filament §4.12.1](https://google.github.io/filament/main/filament.html)

### Inferences
- Suggested fuzz: sheen color ≈ base color × 0.1–0.3 (or a desaturated light tint), sheen roughness 0.3–0.6, masked by SRMF.A or by a cheeks/forehead/upper-lip mask. These values are unverified and artistic. three.js r186 `MeshPhysicalNodeMaterial` already has `sheen`/`sheenRoughness` using a Charlie NDF.
- How UE shades "Fuzz" for skin (UE Fuzz is a Substrate/cloth concept) is not confirmed. MetaHuman may modulate rim specular/roughness rather than add a true sheen lobe.

### Gaps
- No source found describing how the MetaHuman shader consumes the Fuzz channel.

---

## 7. Albedo calibration

### Takeaway
Keep linear skin albedo within roughly 0.04–0.8 (the non-metal bounds), and for real skin much narrower (see inferences). Avoid gain/contrast boosts. SSS and dual-lobe specular already add brightness and saturation, and inflating albedo makes skin waxy/orange.

### Cited Findings
- Non-metal albedo bounds: darkest about 0.04 (carbon), lightest about 0.8 (white paint/snow). — [Shinsoj PBR albedo chart](https://shinsoj.artstation.com/blog/Q9j6/pbr-color-space-conversion-and-albedo-chart)
- sRGB→linear: `L = S/12.92` for S ≤ 0.04045, else `((S+0.055)/1.055)^2.4`. — [CSDN albedo chart](https://blog.csdn.net/cubesky/article/details/106095521)
- Skin albedo is driven mainly by melanin and hemoglobin concentrations, and should be modelled in linear space. — [USPTO 10818038](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/10818038); [Morphable Face Albedo Model, arXiv 2004.02711](https://arxiv.org/pdf/2004.02711)
- Epic: get base color right at a distance, because SSS is harder to perceive far away. — [Creating Human Skin](https://dev.epicgames.com/documentation/unreal-engine/creating-human-skin-in-unreal-engine)
- Meta Reality Labs estimates spectral biophysical skin properties from captured RGB albedo, which is useful for physically constrained albedo ranges. — [Meta research PDF](https://research.facebook.com/file/478628073745496/Estimation-of-Spectral-Biophysical-Skin-Properties-from-Captured-RGB-Albedo.pdf)

### Inferences (unverified this session)
- physicallybased.info lists skin swatches for Fitzpatrick-like types. From memory, these run from about (0.85, 0.6, 0.5) linear for very light skin down to about (0.1, 0.05, 0.03) for very dark skin, and should be checked. A practical sanity check is that light-skin cheek albedo should land around 0.4–0.6 R and 0.25–0.4 G linear, never near 1.0. MetaHuman baked base colors are already calibrated; leave them at gain 1.0 and contrast 1.0.
- Dangers of boosting: gain above 1 pushes R past physically plausible, and SSS then bleeds orange. A contrast boost deepens pore/crease color, which double-counts cavity (already in SRMF/AO). A saturation boost combined with red-shifted SSS gives sunburn.

### Gaps
- physicallybased.info and its API could not be fetched (tool failure), so exact skin swatch values are not cited. Re-fetch `https://physicallybased.info` (Skin I–VI entries) before relying on numbers.
