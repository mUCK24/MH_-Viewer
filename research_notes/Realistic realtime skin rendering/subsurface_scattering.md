# Real-time Subsurface Scattering for Skin (UE5 / MetaHuman → three.js r186 WebGPU/TSL)

Context for the report writer: the viewer's current `src/viewer/materials/SkinMaterial.js` already does a per-channel *wrapped diffuse* (red bleeds further past the terminator) plus a thin-slab back-scatter term for ears/nostrils, and `src/viewer/PostFX.js` uses three.js's `SSSNode` — which is **screen-space shadows (contact shadows), not subsurface scattering** ([three.js SSSNode docs](https://threejs.org/docs/pages/SSSNode.html)). So nothing in the project currently blurs irradiance across the surface. (Project facts from a local grep, not a web source.)

## Screen-space separable SSS (Jimenez et al. 2012/2015)

### Takeaway
Separable SSS is two 1-D blurs (horizontal + vertical) of a *diffuse-only* lighting buffer, with a precomputed 1-D kernel (11/17/25 taps) whose width is scaled per pixel by `sssWidth / linearDepth` and optionally rejected by depth difference ("follow surface"). It is the cheapest physically-motivated screen-space method, fully open source (BSD), and is exactly what UE still calls the "Separable" path; it maps cleanly onto two TSL fullscreen passes.

### Cited Findings
- Reference shader `SeparableSSS.h`: kernel is a `float4` array, RGB = per-channel weights, A = offset; presets: **quality 2 = 25 samples, quality 1 = 17 (default), quality 0 = 11**; comment says quality is relative to 1080p and "for 720p Quality=0 suffices" — [iryoku/separable-sss SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- `sssWidth` is "the global level of subsurface scattering" / filter width "specified in world space units"; blur step = `sssWidth * scale * dir`, multiplied by the strength source and by 1/3 because kernel offsets span −3..3 — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- Per-pixel scale = `distanceToProjectionWindow / depthM` with `distanceToProjectionWindow = 1 / tan(0.5 * radians(SSSS_FOVY))` (FOV must match the camera; linear depth) — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- `SSSS_FOLLOW_SURFACE` (default 0): when 1, each tap fetches depth and lerps back to the centre colour with `s = saturate(300 * distanceToProjectionWindow * sssWidth * abs(depthM - depth))` — more fetches but "more accurate diffusion across the surface" (and this is the depth-aware rejection that prevents bleeding across depth discontinuities) — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- SSS strength per pixel comes from `SSSS_STREGTH_SOURCE` (default = colour alpha; 1 = full, 0 = off); with `initStencil` the first pass `discard`s strength-0 pixels to build a stencil mask so the second pass skips non-skin — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- Kernel construction (`SeparableSSS::calculateKernel`): profile = sum of Gaussians from d'Eon 07 red channel, used for all channels and stretched per channel by a *falloff* colour: `0.100·G(0.0484) + 0.118·G(0.187) + 0.113·G(0.567) + 0.358·G(1.99) + 0.078·G(7.41)`, with `G(v,r) = exp(-(r/(0.001+falloff))²/(2v)) / (2π v)`; the narrowest Gaussian (0.233·G(0.0064)) is omitted as "directly bounced light" handled by *strength*. RANGE = 3 if nSamples > 20 else 2; offsets distributed with EXPONENT 2 (`RANGE·sign·|o|²/RANGE²`, denser near centre); weight = trapezoid area × profile(offset); centre tap moved to index 0; weights normalised per channel; then `kernel[0] = lerp(1, kernel[0], strength)` and other taps `*= strength` — [SeparableSSS.cpp](https://raw.githubusercontent.com/iryoku/separable-sss/master/Demo/Code/SeparableSSS.cpp)
- Default skin parameters in the demo: **strength = (0.48, 0.41, 0.28)**, **falloff = (1.0, 0.37, 0.3)** — [SeparableSSS.cpp](https://raw.githubusercontent.com/iryoku/separable-sss/master/Demo/Code/SeparableSSS.cpp)
- Licence: BSD-style; binary redistributions must include "Uses Separable SSS. Copyright (C) 2012 by Jorge Jimenez and Diego Gutierrez." — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- Unity HDRP team's assessment: screen-space SSS filters "usually composed of 1 or 2 Gaussians and a Dirac delta" (i.e., lerp between original and blurred); "a single Gaussian does a pretty good job at approximating multiple scattering" but even 2 Gaussians struggle with combined single+multiple scattering, and Gaussian mixes have ~7 non-physical degrees of freedom that are hard for artists — [Golubev, Efficient Screen-Space SSS, SIGGRAPH 2018 Advances](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- Diffuse/specular separation in UE: non-view-dependent (diffuse) lighting is separated so specular can be added on top, the diffuse is filtered with the two-pass separable kernel from the profile, then recombined with the full-res image; a per-pixel SSS weight goes in scene-colour alpha (needs 64-bit RGBA target) — [UE Subsurface Profile docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)

### Inferences
- TSL port: (1) skin material outputs diffuse irradiance × (pre-scatter albedo, optional) into an MRT attachment (`mrt({ output, diffuse, ... })` on the PassNode) and specular separately (or `output − diffuse`); alpha/separate channel = SSS mask (skin=1, eyes/teeth/hair/cloth=0). (2) Two fullscreen TSL passes (`Fn` + `RenderTarget` via `convertToTexture`/`QuadMesh`) with a uniform array of 17 `vec4` kernel entries computed on the CPU from the code above, step = `sssWidth·(projectionScale/linearDepth)·dir`, follow-surface lerp, mask early-out. (3) Composite: `specular + albedo × blurredDiffuse` (post-scatter) + emissive. Cost ≈ 2 × 17 taps (+17 depth taps with follow-surface) per skin pixel; both passes can run at full res at 1080p on desktop GPUs comfortably (estimate, unmeasured).
- `sssWidth` for MetaHumans in metres (three.js units): Jimenez's demo worked in its own units; tune so the red spread is ~ the UE "~1.2 cm visible scatter distance" (see next section).
- Jimenez's falloff-stretched single profile is a non-physical but very controllable look; it is what UE's legacy "Separable" profile (Scatter Radius / Falloff Color / Subsurface Color) maps to.

### Gaps
- The 2015 CGF paper ("Separable Subsurface Scattering", Jimenez, Zsolnai, Jarabo et al.) — pre-integrated rank-1 separable kernel fitted to a 2-D profile, and its quoted timings — was not fetched; I have no sourced ms costs for separable SSS.
- No sourced timing for UE's separable pass.

## UE Subsurface Profile & Burley normalized diffusion (incl. MetaHuman values)

### Takeaway
UE's Subsurface Profile is a deferred screen-space post-process on diffuse lighting; profiles live in the GBuffer (≤255 per scene). Since 4.26 it can use Burley normalized diffusion (parameterised by Surface Albedo + Mean Free Path colour × distance, in cm with a World Unit Scale) and it *requires TAA* because Burley is sampled stochastically; Separable remains the fallback. The Burley profile R(r) = A·s·(e^{−sr/d} + e^{−sr/(3d)})/(8πd·r) is normalised, importance-samplable via an analytic CDF, and has published albedo→s fits.

### Cited Findings
- Profile parameters (Burley group): Surface Albedo (should match base colour), Mean Free Path Color (per-channel penetration, scaled by MFP Distance), Mean Free Path Distance, World Unit Scale (world units → cm), Enable Burley. Legacy: Scatter Radius (world units), Subsurface Color (weight), Falloff Color, Boundary Color Bleed. Transmission: Extinction Scale, Normal Scale, Scattering Distribution, IOR, Transmission Tint Color (Burley only). Dual specular: Roughness 0/1, Lobe Mix — [UE Subsurface Profile docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- UE default profile is "close to Caucasian skin"; for light skin the visible scatter distance is about **1.2 cm** — [UE Subsurface Profile docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- Engine default constructor values (UE 4.27 Python API): `mean_free_path_color = [1.0, 0.088964, 0.072095]`, `mean_free_path_distance = 2.6748` (cm). NOT confirmed to be the MetaHuman skin profile — [search summary of UE 4.27 SubsurfaceProfileStruct](https://docs.unrealengine.com/4.27/en-US/PythonAPI/class/SubsurfaceProfileStruct.html); the UE5 API page shows only placeholder defaults — [UE5 SubsurfaceProfileStruct](https://dev.epicgames.com/documentation/en-us/unreal-engine/python-api/class/SubsurfaceProfileStruct)
- `enable_mean_free_path`: when on uses mean free path instead of *diffuse* mean free path (dmfp); `tint` = per-channel mix between original and filtered (non-PBR); `extinction_scale` 1 = physically correct; `distance_scale` scales transmission and scattering (back-compat); `implementation` hint allows mixing techniques per scene — [UE5 SubsurfaceProfileStruct](https://dev.epicgames.com/documentation/en-us/unreal-engine/python-api/class/SubsurfaceProfileStruct)
- Rendering: base shading = Lambert diffuse + GGX specular (no metallic); diffuse downsampled for performance, separable two-pass blur with profile kernel; Burley "is more physically accurate" and "requires TAA to display properly" — [UE docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- Checkerboard vs full-res: legacy checkerboard stored diffuse in half the pixels and specular in the other half (loses pore detail); current full-res packs diffuse+specular RGBA per pixel, better pores/wrinkles and more TAA-stable. `r.SSS.Checkerboard` 0/1/2 (2 = auto, default); `r.SSS.Scale` (0 disables); `r.SSS.SampleSet`; needs 64-bit scene colour (FloatRGBA); `ShowFlag.VisualizeSSS 1` — [UE docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- Perf notes: full-res is typically faster than checkerboard on 64-bit scene colour; masking non-skin with Opacity = 0 lets those pixels skip the SSS post-process — [UE docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- Documented limitations: no mobile/forward support, banding with large scatter radius under extreme lighting, "no backscatter", **grey outlines where non-SSS materials occlude SSS materials** — [UE docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- `r.SSS.Burley.Quality` (default 1; 0 = fallback that runs scattering with Separable and transmission with Burley); `r.SSS.HalfRes` (default 1 = parts run at half resolution; 0 = full quality); `r.SSS.Quality` = recombine-pass quality — third-party cvar wiki, not Epic docs: [r.sss.burley.quality](https://indxzero.github.io/ue544cvarwiki/articles/r.sss.burley.quality), [r.sss.halfres](https://indxzero.github.io/ue544cvarwiki/articles/r.sss.halfres), [r.sss.quality](https://indxzero.github.io/ue544cvarwiki/articles/r.sss.quality)
- Burley profile (Christensen & Burley 2015): R(r) = w·(e^{−sr/ℓ} + e^{−sr/(3ℓ)})/(8πℓ r) with w = A·s so ∫R·2πr dr = A; for the searchlight/mfp parameterisation **s = 1.85 − A + 7|A − 0.8|³**, avg relative error 5.3% vs Monte Carlo; importance-sampling CDF of R(r)·r: **cdf(r) = 1 − ¼e^{−sr/ℓ} − ¾e^{−sr/(3ℓ)}**; using diffuse mean free path d instead of ℓ "just requires a different expression for s" — [Christensen, SIGGRAPH 2015 talk](https://history.siggraph.org/wp-content/uploads/2022/10/2015-Talks-Christensen_An-Approximate-Reflectance-Profile-for-Efficient-Subsurface-Scattering.pdf); [Pixar tech memo 15-04 page](https://graphics.pixar.com/library/ApproxBSSRDF)
- Unity HDRP's real-time Burley ("Disney SSS"): two parameters A and s (both colours), s ∝ 1/scattering distance (exposed in UI); profile is normalised so it is an energy-conserving blur and can be used directly as a PDF; **importance-sample the channel with the largest scattering distance (red for skin)**; CDF inverted numerically with Halley's method; Fibonacci sequence for the polar angle; samples precomputed offline on a disk — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- HDRP bilateral weighting: re-evaluate the profile at the true Euclidean entry–exit distance (using depth), but since PDF can't be corrected, **renormalise weights to sum to 1**; disk oriented parallel to screen ("performs quite well in practice") vs tangent plane (needs geometric normal, shading normal causes artefacts) — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- HDRP perf: compute shader with LDS cache of radiance + linear depth (2-texel border), Z-order threads, hierarchical stencil to skip tiles; LOD: disable for sub-pixel disks, **21 samples** medium, **55** large; **random per-pixel rotation** trades structured artefacts for noise cleaned by TAA; on PS4 limited to 21 spp, **1.16 ms** for convolution + diffuse/specular merge (for the shown scene) — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- HDRP vs Jimenez Gaussian mix: Burley gives "sharper visuals, which preserve more normal mapping details given the same scattering distance", single parameter easy to tune; limitations: lighting is not importance sampled → noise under non-band-limited lighting; very large screen footprints thrash the texture cache — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- Albedo texturing modes: **post-scatter** (apply albedo only at exit; right for scanned/photo albedo that already contains bleed — the MetaHuman case) vs **pre- and post-scatter** (sqrt-style split, blurs albedo, softer) — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)

### Inferences
- Porting Burley to TSL: same diffuse MRT, but one 2-D pass (not separable) with N precomputed disk samples (e.g. 16–32) stored as a uniform array (radius in units of d, angle), per-pixel rotation from interleaved-gradient noise, weights = R(r_true)/pdf(r_disk) renormalised per channel, depth rejection. It *needs temporal accumulation* — the viewer would need a TRAA/TAA node (three.js r186 has `traa()` in addons; not verified here) or a cheap per-pixel history blend, otherwise visible noise. That makes it a bigger lift than separable.
- MetaHuman mapping: Mean Free Path Color ≈ (1.0, 0.089, 0.072) × 2.67 cm (engine default) suggests red dmfp ≈ 2.7 cm and green/blue ≈ 2 mm — if MetaHuman uses these defaults. Because these numbers are *diffuse mean free path* (not visible radius), the visible blur is a fraction of that; UE's "≈1.2 cm visible scatter distance" is the better tuning target for a separable kernel width (unverified relation).
- WebGPU has no stencil-tile hierarchy exposed via three.js PassNode; masking will be per-pixel early-out on the mask channel.

### Gaps
- Actual MetaHuman skin Subsurface Profile asset values (MFP colour/distance, World Unit Scale, dual-specular Roughness0/1/LobeMix) not found online; must be read from the asset in-editor (UE MCP / Python `unreal.load_asset(...).get_editor_property('settings')` would do it — the project has UE tooling).
- UE Burley internals (BurleyNormalizedSSS.ush: adaptive sample count, variance-guided resampling, half-res, history reuse) were not documented in sources I could reach; the third-party cvar wiki is the only source for HalfRes/Burley.Quality.
- The dmfp-based s fit (believed to be s = 3.5 + 100(A − 0.33)⁴ in Pixar memo 15-04) could NOT be verified — treat as unverified.

## Pre-integrated skin shading (Penner 2011) and curvature

### Takeaway
Pre-integrated skin bakes the skin profile convolved with a cosine over a ring of radius r into a 2-D LUT indexed by (N·L, curvature 1/r), so scattering costs one texture fetch per light in the forward shader with no extra passes. It is old (2011) but still the cheapest option and works in forward renderers; it cannot bleed across shadow edges or across geometry and needs a curvature map.

### Cited Findings
- Penner & Borshukov, "Pre-Integrated Skin Shading", GPU Pro 2 (2011), pp. 41–55 — [Game Engine Gems DB](https://www.gameenginegems.com/gemsdb/article.php?id=1103)
- Approach: pre-blur the diffuse BRDF with a skin profile; curvature (1/radius) from similar triangles and derivatives; simple pixel shader with inputs stored in textures — [Penner SIGGRAPH 2011 slides](https://www.slideshare.net/slideshow/penner-preintegrated-skin-rendering-siggraph-2011-advances-in-realtime-rendering-course/13966747)
- LUT axes: X = N·L remapped `NdotL*0.5+0.5`, Y = 1/r; curvature 0..1 mapped to r 2..16 in one implementation; separate SH LUT for indirect (ZH0/ZH1 vs curvature); integration should span to π (profile non-zero below horizon for small r); curvature baked in xNormal/Substance rather than computed at runtime; shadow-penumbra scattering from the paper not implemented → artefacts at shadow edges; analytic curve fits can replace the LUT — [Simon's Tech Blog](https://simonstechblog.blogspot.com/2015/02/pre-integrated-skin-shading.html)
- A known bug: Penner's sample code integrated −π/2..π/2 instead of −π..π — [Jon Moore, Notes on Skin Shading](https://jonmoore.squarespace.com/blog/2014/4/19/notes-on-skin-shading.html)
- Original paper also handles small-scale scattering by using differently blurred normals per colour channel and scattering across shadow penumbrae via a shadow LUT (from slides summary) — [Penner slides](https://www.slideshare.net/slideshow/penner-preintegrated-skin-rendering-siggraph-2011-advances-in-realtime-rendering-course/13966747)

### Inferences
- The viewer's existing per-channel wrapped diffuse is effectively a crude curvature-independent pre-integration. Upgrading to a proper (N·L, curvature) LUT is a small, cheap step (TSL `texture(lut, vec2(ndl*0.5+0.5, curv))`), and curvature can be computed at runtime as `length(fwidth(N))/length(fwidth(P))` (standard trick; aliasing-prone; a baked map is more stable for MetaHuman heads).
- Pros vs screen-space: no extra passes/targets, no silhouette halos, no TAA dependency, works per light in forward. Cons: no bleeding across shadow edges or across texture/normal detail (pores stay crisp/plasticky unless normals are per-channel blurred), curvature map artefacts, needs per-channel normal softening to look right.
- Best practical combo for a browser: pre-integrated/wrap diffuse *or* screen-space blur, not both (double-counting softness); keep the cheap path as LOD/fallback.

### Gaps
- No sourced perf numbers for pre-integrated vs screen-space.

## Transmission / back-scatter for thin regions (ears, nostrils)

### Takeaway
Real-time transmission uses the same diffusion profile evaluated at a thickness d: thickness from the shadow map (light-space depth difference, Jimenez 2010) or from a baked thickness map, max of both in HDRP. Jimenez's `SSSTransmittance` is a drop-in function.

### Cited Findings
- `SSSTransmittance`: scale = `8.25·(1 − translucency)/sssWidth`; shrink position along normal by 0.005 to avoid artefacts; thickness `d = scale·|d1 − d2|` where d1 = shadow-map depth × light far plane and d2 = fragment's light-space z; profile = sum of six weighted `exp(−d²/v)` with v = 0.0064, 0.0484, 0.187, 0.567, 1.99, 7.41 and RGB weights (e.g. first = (0.233, 0.455, 0.649)); result `profile · saturate(0.3 + dot(L, −N))` — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- HDRP thin-object mode (Jimenez model): planar slab of constant thickness from an artist thickness map, back face normal = −front normal, back face uniformly lit and shares the front's shadow fetch, analytic integration of the profile over the back face, transmit twice, apply front albedo — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- HDRP thick mode: shadow-map thickness alone was too imprecise for fine features, so they take **max(shadow-map thickness, baked thickness)**; "requires some tweaking" — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- UE: transmission controlled by Extinction Scale, Normal Scale, Scattering Distribution, IOR, Transmission Tint (Burley only); docs list "no backscatter" as a limitation of the screen-space SSS — [UE docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)

### Inferences
- In three.js r186 the key light's shadow map is accessible to a custom lighting model (the viewer already builds custom `LightingModel`s for skin/cloth); sampling it a second time with a raw depth comparison is the main implementation hurdle (shadow maps are usually compared, not read — may need a depth texture on `light.shadow.map`). A baked/thin-slab fallback (already present) is fine for ears; shadow-map thickness mainly adds correct behaviour when a hand/object occludes.

### Gaps
- UE's exact Burley transmission formula not documented publicly in fetched sources.

## Existing open-source implementations / portability

### Takeaway
The only directly portable, permissively licensed reference is Jimenez's separable-sss (HLSL, BSD). Unity HDRP (Burley disk sampling) is the best-documented Burley reference; Babylon.js ships a WebGL Burley-style screen-space SSS with diffusion profiles via its PrePassRenderer. three.js has no skin SSS post-process (its `SSSNode` is screen-space shadows; `SubsurfaceScatteringShader` is a GDC 2011 translucency hack for WebGL).

### Cited Findings
- iryoku/separable-sss: HLSL header + C++ kernel generator, BSD — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h), [SeparableSSS.cpp](https://raw.githubusercontent.com/iryoku/separable-sss/master/Demo/Code/SeparableSSS.cpp)
- Babylon.js: `SubSurfaceConfiguration` holds prepass params for screen-space SSS, diffusion profile accessors, filter radii and a Burley diffusion-profile sampler in polar coordinates; profiles added via `scene.prePassRenderer` `addDiffusionProfile(color)`; max 5 profiles noted in one docs build; API changed between 8.x (`ssDiffusionS`, `metersPerUnit`) and 9.x (`ssDiffusionD`, `ssFilterRadii`) — [Babylon 9.18 d.ts](https://app.unpkg.com/@babylonjs/core@9.18.0/files/Rendering/subSurfaceConfiguration.d.ts), [8.12.1 d.ts](https://app.unpkg.com/@babylonjs/core@8.12.1/files/Rendering/subSurfaceConfiguration.d.ts), [Babylon typedoc](https://documentation-6yx6en5g3-babylonjs.vercel.app/typedoc/classes/BABYLON.SubSurfaceConfiguration)
- Babylon PrePassRenderer renders meshes to MRT then composites via post-processes (needed for SSS) — [prePassRenderer d.ts](https://app.unpkg.com/@babylonjs/core@9.18.0/files/Rendering/prePassRenderer.pure.d.ts)
- Unity HDRP Diffusion Profile docs (artist-facing parameters: scattering distance colour, world scale, transmission modes) — [Unity HDRP Diffusion Profile](https://docs.unity3d.com/Packages/com.unity.render-pipelines.high-definition@14.0/manual/Diffusion-Profile.html)
- three.js: `SSSNode` = screen-space shadows; `SubsurfaceScatteringShader` based on GDC 2011 translucency approximation; a forum user reports it stopped working under WebGPU — [SSSNode docs](https://threejs.org/docs/pages/SSSNode.html), [SubsurfaceScatteringShader docs](https://threejs.org/docs/pages/module-SubsurfaceScatteringShader.html), [forum](https://discourse.threejs.org/t/pbr-based-subsurface-scattering-shader-does-not-work/37200)
- three.js forum thread on screen-space skin SSS has no code; only a pointer to Der Schmale's demo (derschmale.com/lab/doodles/skinsss/build/), no source linked — [three.js forum](https://discourse.threejs.org/t/skin-shading-with-screen-space-sub-surface-scattering/83939)

### Inferences
- Babylon's shader (Apache-2.0 per the repo's licence, not verified here) is the closest WebGL Burley port and worth reading for the disk sample generation and per-profile handling, but its MRT/prepass plumbing does not carry over; only the GLSL math does.
- Filament, Godot: not researched within budget (Godot 4's screen-space SSS is a Jimenez-style separable variant from memory — unverified).

### Gaps
- Did not verify Babylon's source file paths/licence, Godot or Filament implementations.

## Common artefacts and fixes

### Takeaway
Main artefacts are silhouette halos / background bleeding (fix: depth-aware weights, follow-surface, mask), bleeding onto eyes/hair/teeth (fix: per-pixel SSS mask, treat masked taps as rejected rather than black), grey outlines where non-SSS occluders overlap skin, noise (Burley; fix: TAA), and loss of pore detail (fix: post-scatter albedo, full-res diffuse).

### Cited Findings
- Bilateral/depth weighting "is very important… to avoid the background bleeding onto the foreground, and vice versa" — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- Follow-surface depth lerp (`300·distToProj·sssWidth·|Δdepth|`) and stencil-from-strength masking — [SeparableSSS.h](https://raw.githubusercontent.com/iryoku/separable-sss/master/SeparableSSS.h)
- UE: grey outlines where non-SSS materials occlude SSS; banding for large radii; checkerboard loses detail; Burley needs TAA; Boundary Color Bleed controls blending between adjacent SSS materials — [UE docs](https://dev.epicgames.com/documentation/en-us/unreal-engine/subsurface-profile-shading-model-in-unreal-engine)
- Burley noise from undersampled non-band-limited lighting; TAA used to suppress — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)
- SSS colour bleed at shadow boundaries is "very subtle if the shadow is soft" (common misconception that it is pronounced) — [Golubev 2018](https://www.advances.realtimerendering.com/s2018/Efficient%20screen%20space%20subsurface%20scattering%20Siggraph%202018.pdf)

### Inferences
- For this viewer: write a mask channel (skin=1; eyes, caruncle, teeth, hair cards/strands, eyebrows, cloth = 0). In the blur, for taps whose mask is 0, substitute the centre sample (same trick as follow-surface) instead of zero, which avoids both the dark/grey halo and colour bleeding onto the eyes. Strand hair is drawn over skin — hair pixels must write mask 0 and their colour must not enter the diffuse buffer.
- Pass only diffuse into the blur; adding specular back afterwards avoids blurred, reddish highlights (colour shift). Remove/reduce the existing per-channel wrap when the blur is on, to avoid over-softening and an orange cast.

### Gaps
- No sourced quantitative comparison of artefact fixes.

---

### Overall recommendation (inference, for the report writer)
1. **Implement Jimenez separable SSS first** as a TSL post pass: diffuse+mask MRT from the skin material, 17-tap (11 at lower quality) H+V blur, CPU kernel from `calculateKernel` with strength (0.48, 0.41, 0.28) / falloff (1.0, 0.37, 0.3), follow-surface + mask rejection, post-scatter albedo recombine. Deterministic (no TAA needed), cheapest, BSD source, matches UE's "Separable" path which UE itself falls back to at `r.SSS.Burley.Quality 0`.
2. **Optionally swap the kernel to a Burley profile** sampled along the separable axes (approximation) driven by UE-style MFP colour/distance so values can be copied from the MetaHuman profile asset — keeps the separable cost while matching UE parameters.
3. Keep the existing wrap-diffuse / upgrade to a Penner LUT as the low-cost fallback (mobile / when SSS pass disabled), and upgrade transmission to Jimenez `SSSTransmittance` with shadow-map thickness, max'd with the existing thin-slab term.
4. Full 2-D Burley disk sampling (HDRP-style) only if a temporal AA/accumulation pass is added.
