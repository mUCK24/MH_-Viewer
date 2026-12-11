# Groom sim plan

As of 2026-12-10. Online copy: https://claude.ai/artifact/6XANHCxTVEc453uHhe3qgd (predates the
code review below; this file is the current version).

## Goal and scope

Scalp grooms in 3DViewr should swing, settle and collide with the head and shoulders the way they
do in Unreal, at under 1 ms of GPU time per frame on the groom characters. The approach copies
Unreal's: simulate a small set of guide strands on the GPU with an XPBD solver, then interpolate
every rendered strand from its guides.

- **In scope:** scalp hair (bob, updo, afro, swept-up), gravity, head motion from the idle
  animations, stretch and bend constraints, collision with a few body capsules, a velocity-grid
  stand-in for hair-to-hair friction, panel controls and a saved config.
- **Out of scope for now:** wind and other external forces beyond air drag, full Cosserat rods with
  twist, facial grooms (brows, lashes, beard and moustache stay on their blendshape binding), hair
  cards, and the WebGL 2 fallback (no compute there, so the groom stays rigid).

## How Unreal does it

Unreal simulates only the guide strands, in Niagara on the GPU, with an XPBD solver. All rendered
strands then follow their guides by interpolation
([physics overview](https://dev.epicgames.com/documentation/en-us/unreal-engine/hair-physics-in-unreal-engine---overview),
[interpolation](https://dev.epicgames.com/documentation/unreal-engine/groom-interpolation-in-unreal-engine)).

| Area | Unreal behaviour | Our equivalent |
| --- | --- | --- |
| Guides | Simulation guides, imported or generated from the strands; Strands Size = particles per guide | Guides generated in `groom2hair.mjs`, 16 points each |
| Solver | Groom Rods (Cosserat) or Groom Springs (angular springs), XPBD, fixed 24 Hz, sub-steps + iterations | Angular-spring XPBD in a TSL compute pass, fixed step, sub-steps |
| Rest pose | Constraints pull towards the groomed shape so the style holds under gravity | Bend constraint targets the rest shape, expressed in the root's frame |
| Stretch / bend | Stiffness, damping, root-to-tip scale curve | Same parameters, the curve as a root/tip pair |
| Forces | Gravity vector, air drag, air velocity | Gravity, air drag (air velocity later) |
| Collision | Physics asset primitives, friction, collision radius | A few hand-placed capsules on head, neck, shoulders |
| Hair-to-hair | Strand Viscosity through an averaged velocity grid | Phase 5: velocity grid, same idea |
| Interpolation | Strands follow the guide's deformation, rotation included | Rest offset from the guide rotated by the guide segment's rotation, not only translated |
| Component | Linear / angular velocity scale, teleport distance reset | Same three, used when characters switch |

Source for the settings:
[Enabling physics simulation on grooms](https://dev.epicgames.com/documentation/en-us/unreal-engine/enabling-physics-simulation-on-grooms-in-unreal-engine).

## Current state of the viewer

Scalp strands are rigid to the `head` bone today, and nothing in the pipeline produces guides or
collision bodies.

- `src/viewer/hair/HairStrands.js` parents the groom to the head bone. The vertex shader reads
  quantised points (a `uvec2` per point) and a packed snorm8 tangent + width word from storage
  buffers (12 bytes per point on the GPU) and expands each segment into a camera-facing ribbon.
- **Tangents are baked per point** (`buildGeometry`, the `strandTangents` buffer). The ribbon
  direction and the Kajiya-Kay shading both use them, so any change to the strand shape must also
  change the tangent.
- Facial grooms already deform per strand: each root is bound to a head-mesh triangle and a
  3-texel deform texture (offset, rotation, rest root) moves the whole strand rigidly. Only the
  idea carries over (deformation applied after dequantising, in file meters); the simulation needs
  per-point storage buffers, not a per-strand texture.
- Motion vectors: `previousPositionNode` is the current strand point (`HairStrands.js:490`), so
  only object motion reaches TRAA. Simulated motion needs previous-frame positions.
- The geometry's bounding box is the groom bbox plus 1 cm (`HairStrands.js:292`) and the meshes
  are frustum-culled; swinging hair can leave it.
- `.hair` (spec in `scripts/lib/hairfile.mjs`) stores strands resampled to a fixed point count
  (24 for scalp grooms), shuffled for LOD (any prefix is a uniform subsample), plus widths and root
  UVs. There is no guide section.
- Scalp groom sizes: afro 51,367 strands, CineMale02 hair13 60,489, messy 64,445, bob 84,913,
  updo 89,680, swept-up (Realestate) 103,710.
- `scripts/ue_dump_groom.py` dumps rendered strands only, through the HairCardGenerator hook;
  Unreal's own simulation guides are not reached.
- The character GLBs carry no physics asset.
- `Viewer.frame()` calls `character.update( dt, t )` (animation mixer), then
  `hair.update( camera, renderer )`, then renders. Bone world matrices are only refreshed by the
  render, so at `hair.update` time the head bone's `matrixWorld` is one frame old.
- The turntable rotates `character.root` (`Viewer.js:487`).
- `Settings/Default.json` is one shared config for every character, with one block per groom
  layer (`hair`, `brows`, `beard`, `mustache`), not per groom asset.
- Strand hair costs 6–14 ms of GPU time in close-ups (bob, Pia, 1920×1440), almost all of it
  overdraw. The simulation budget sits on top of that.

## Architecture

Three stages: guides are chosen offline, simulated in one compute pass per sub-step, and read by
the ribbon vertex shader (or by a compute pass that writes deformed points, see phase 2).

```
Offline · groom2hair.mjs
  Unreal strands (ue_dump_groom.py) -> Pick guides (k-means, 16 points) -> .hair with guides (3 weights per strand)
        | guides, rest pose, weights
        v
Every frame · HairSim.js compute pass (world space)
  Pin roots (fresh head bone matrix) -> Integrate (gravity, drag, 60 Hz) -> Constraints (stretch, bend to rest) -> Collide (capsules, friction grid)
                                    ^------------------- repeat per sub-step --------------------------------------'
        | simulated guide positions, current + previous frame, converted to head space
        v
Draw · HairStrands.js (vertex shader, or a deform compute pass feeding it)
  Guide segments (current + previous) -> Rotate rest offset + tangent (3 guides per point) -> Ribbons (pre-pass, lit, shadow, motion vectors)
```

- **Simulation space:** the solver runs in world space so head motion produces inertia; roots are
  pinned to the head bone each sub-step. Results are converted back into the groom's head space
  for drawing. Root motion from the turntable is removed before solving (Motion scale applies to
  animation only), or the spin flings the hair outward.
- **Interpolation:** a rendered point at parameter `t` samples each of its 3 guides at `t` (lerp
  between two of the 16 guide points), takes the rotation of that guide segment from rest to now,
  and applies it to the point's rest offset from the guide and to its tangent. A pure translation
  (current minus rest) would shear strands that sit a centimetre off their guide once the guide
  swings, and leave the baked tangents pointing the wrong way.

## Implementation phases

Five phases. Each one ships behind a Simulation toggle that defaults to off until phase 4, so the
rigid groom stays the fallback.

1. **Guides in the `.hair` file**
    - `scripts/groom2hair.mjs`: pick guides by k-means on root position plus strand shape (target
      about 1 guide per 50–100 strands: 500–2,000 guides for the 51k–104k strand scalp grooms),
      resample each guide to 16 points.
    - For every rendered strand, store its 3 nearest guides and weights, matched by root distance
      and shape (uint16 indices, two unorm8 weights, the third implied: 8 bytes).
    - `scripts/lib/hairfile.mjs`: new flag bit and sections (guide points, per-strand guide
      indices + weights); old files still load. Write the per-strand section in the same shuffled
      `order` as positions and widths, so the LOD prefix stays valid; guide indices point into the
      unshuffled guide list.
    - Done when: all four groom characters re-export, file growth under 10 %, and a debug view
      draws the guides over the strands.
    - **Status (2026-12-11, branch `groom-sim`): done.** The `.ucurves` dumps weren't on disk, so
      `scripts/hair-guides.mjs` appends guides to the existing files instead of re-exporting from
      Unreal (strands byte-identical, so the hair renders exactly as before);
      `groom2hair.mjs --guides auto` does the same for new exports. Results at 1 guide per 75
      strands, under 2.1 s per groom:

      | Groom | Strands | Guides | Root to main guide (mean / p95 / max) | File |
      | --- | --- | --- | --- | --- |
      | Swept-up (Realestate) | 103,710 | 1,383 | 3.1 / 5.4 / 13.9 mm | +6.2 % |
      | Updo | 89,680 | 1,196 | 3.1 / 6.2 / 30.7 mm | +6.2 % |
      | Bob | 84,913 | 1,132 | 3.1 / 5.7 / 29.2 mm | +6.2 % |
      | Messy | 64,445 | 859 | 3.3 / 5.8 / 14.6 mm | +6.2 % |
      | hair13 (CineMale02) | 60,489 | 807 | 3.6 / 6.3 / 12.5 mm | +6.2 % |
      | Afro (Kioko, F3) | 51,367 | 685 | 4.6–4.8 / 8.5–8.9 / 16–17 mm | +6.2 % |

      Weights use inverse distance smoothed by half the guide spacing (5–7 mm), so only 0–2 % of
      strands follow a single guide (31 % with a sharp falloff, which would show seams between
      clumps once guides move). Panel → Hair → Show sim guides draws them over the frame; checked
      on Realestate, Kioko, Formal OW F3 and CineMale02 Groom.
2. **Interpolation with a static guide pose**
    - Rotate each point's rest offset and its tangent by the guide segment rotation, blended over
      3 guides (see Architecture), after dequantising, in file meters.
    - Build both routes and measure them on Realestate (103,710 strands, about 5M vertices per
      pass) in a Face shot:
      - **Vertex shader:** about 6 guide-point reads per vertex (2 per guide) plus the rotation,
        in each of the three passes (pre-pass, lit, shadow). No extra memory.
      - **Deform compute pass:** once per frame, writes deformed points and tangents; the three
        passes read them as today. Costs about 20 MB per groom (Realestate, half-float points),
        about 40 MB with the previous frame kept for motion vectors.
    - Keep the cheaper one; the other stays documented as the fallback.
    - Done when: guides at their rest pose give pixel-identical hair, a hand-bent guide visibly
      drags its strands with correct ribbon facing and highlights, and the route choice is
      recorded with its timings.
    - **Status (2026-12-11, branch `groom-sim`): done; the compute route is the default.**
      `src/viewer/hair/HairGuides.js` holds the guide buffers, a frame pass (per guide point:
      displacement and shortest-arc rotation of its tangent, recomputed when the pose changes) and
      both routes; `HairStrands.guideRoute` switches them. The rotation fades in over the first
      guide segment so roots stay on the scalp. Panel → Hair → Follow guides (off by default) and
      Test bend (guides rotated rigidly about their roots, ±60°).
    - Rest pose: the vertex route is bit-identical to the rigid groom (pre-pass normals compared
      with stepped frames: 0 of 4.4M values differ; a 5° bend changes 22 %, and returning to 0°
      restores it exactly). The compute route re-quantises into the grown bbox, moving points by
      under 5 µm (strands are 80 µm wide): 5.5 % of pre-pass values flip a dither sample, fewer
      than a 0.5° bend (9.2 %); not visible.
    - Bending: Realestate (±35°, all guides; one region of 74 guides) and Kioko's afro (−30°)
      swing coherently, highlights and ribbon facing follow, curls keep their shape, no seams.
    - Timing, Realestate Groom, Face shot, 1271×1440, GPU timestamps of the render passes (median
      of 3 runs × 40 frames; the compute route re-deforms every frame, as under the solver):

      | Strands drawn | Rigid | Vertex route | Compute route (render + deform pass) |
      | --- | --- | --- | --- |
      | 32k (distance LOD) | 6.75 ms | 7.21 ms (+0.46) | 7.14 + 0.13 ms (+0.52) |
      | 103,710 (LOD off) | 9.96 ms | 10.81 ms (+0.85) | 9.76 + 0.33 ms (+0.13) |

      Upper and Full body shots are too light to measure: the rigid baseline alone swings
      3.7–6.0 ms between repeats (GPU clocks), larger than the difference. The deform pass itself
      costs 0.07–0.13 ms there.
    - Why compute: same cost at LOD, much cheaper with many strands, its cost doesn't grow with
      extra passes (each shadow-casting light adds one), and phase 3 needs the previous frame's
      points for motion vectors, which is one more buffer here but double the guide reads in the
      vertex route. Memory: 12 bytes per strand point (Realestate 29.9 MB, bob 24.5 MB), plus the
      previous frame in phase 3.
3. **Solver (TSL compute)**
    - New `src/viewer/hair/HairSim.js`: storage buffers for position, previous position and rest
      pose per guide point, plus the previous frame's displayed positions; one compute dispatch per
      sub-step, one thread per guide (stretch and bend solved Gauss-Seidel along the strand inside
      the thread, so no sync between threads until collision).
    - Before dispatching, refresh the head bone with `head.updateWorldMatrix( true, false )`, or
      the pinned roots trail the rendered head by a frame.
    - Per step: pin roots to the head bone, integrate gravity and drag, solve stretch then bend
      (towards the rest shape in the root frame), damp, write velocity.
    - Fixed 60 Hz step with 2 sub-steps, an accumulator in `Viewer.frame()` fed from its `dt`
      (already clamped to 0.1 s, so at most 6 steps a frame), interpolated for display. Time comes
      from `viewer.frame( t )`, never `performance.now()`, so stepped tests repeat exactly.
    - Motion vectors: feed the previous frame's simulated positions into `positionPrevious`.
    - Grow the geometry bounding box by the maximum swing (about the strand length), or turn off
      frustum culling while simulating.
    - Done when: the bob settles under gravity without drooping, swings on a scripted head turn
      and with the idle animation, holds still with no jitter when the head is still, the
      turntable does not fling it, and fast swings show no TRAA smear.
    - **Status (2026-12-11, branch `groom-sim`): done, with these changes to the plan.**
      `src/viewer/hair/HairSim.js`, one dispatch per frame (all sub-steps and iterations inside the
      thread). Panel → Hair → Simulate (off by default, turns on Follow guides), with Keep groomed
      shape, stiffness root / tip, gravity, air drag, damping, follow head, sub-steps, iterations
      and Restart from groom; saved as `followGuides`, `simulate` and `sim` in the `hair` block.
      - **Time step:** no fixed 60 Hz accumulator. Each frame's `dt` is split into equal sub-steps
        of at most 1/120 s, so the solver always ends at the frame's own time and needs no display
        interpolation (an accumulator leaves the pinned roots up to a step behind the head).
        Stepped tests still repeat exactly, since `dt` comes from `viewer.frame()`.
      - **Space:** the character's space in meters (root transform, unit scale out), so the
        turntable doesn't move the hair (180° of spin: under 21 µm).
      - **Stretch:** follow-the-leader (Müller et al. 2012), not XPBD compliance; inextensible
        (worst segment stretch 0.09 % during shakes). Splitting the stretch fix between both
        points, and Müller's FTL velocity term, both kept upright strands (the swept-up style)
        swinging forever at rest; FTL without that term settles.
      - **Bend:** each segment pulled towards its groomed direction turned with the head;
        stiffness per sub-step for a 2 mm segment, stiffer for shorter ones (0.3 mm segments of
        short guides couldn't hold against gravity's 0.7 mm per step and jittered).
      - **Gravity relative to the groom (Keep groomed shape, default 100 %):** grooms are authored
        hanging under gravity, so plain gravity sagged them again (afro: 24 mm mean, 60 mm max,
        visibly flatter curls). The solver takes off the gravity the groom was made under,
        turned with the head; upright, the groom holds exactly, tilts and inertia still move it.
      - **Motion vectors:** the deform pass keeps last frame's points (`deformed.previous`, +8
        bytes per strand point) for `positionPrevious`; while hair swings with the head still,
        338k pre-pass pixels carry motion, back to the noise floor once settled. Smear at speed
        not judged in the stepped preview.
      - **Bounds:** the compute route's bbox (grown by half the groom size on each side) is also
        the culling box; points beyond it would clamp.
    - Results (head shaken ±30° about the vertical at 1 Hz on top of the paused idle pose, 60 Hz
      steps; still = the largest move of any guide point over one frame, settled after 2.5 s):

      | Groom | Guides | Settled tip offset, mean / max | Still | Shake, max swing | 2 s after the shake |
      | --- | --- | --- | --- | --- | --- |
      | Realestate swept-up | 1,383 | 1.0 / 3.5 mm | 6 µm | 48 mm | 0.01 mm |
      | Kioko afro | 685 | 2.3 / 4.6 mm | 5 µm | 74 mm | 0.01 mm |
      | Formal OW F3 afro | 685 | 2.3 / 4.8 mm | 8 µm | 79 mm | 0.02 mm |
      | CineMale02 hair13 | 807 | 3.2 / 6.0 mm | 10 µm | 142 mm | 0.28 mm |

      With the idle animation playing (Realestate) the hair stays stable and moves up to about
      19 mm per half-second against the head. The bob has no groom character, so it is untested.
    - Cost (Realestate, GPU timestamps, 100 dispatches each): solver 0.024 ms (2 sub-steps × 4
      iterations; 0.045 ms at 4 × 10); deform pass 0.03 ms for the 8.3k strands LOD draws in the
      Upper shot, 0.53 ms with all 103,710; previous-frame copy 0.006 ms. CPU 0.05 ms per frame.
      Memory: solver state 32 bytes per guide point (Realestate 0.7 MB); the compute route now 20
      bytes per strand point (Realestate 49.8 MB).
4. **Collision with the body**
    - Hand-placed capsules (head, neck, upper chest, shoulders) parented to bones. MetaHuman
      skeletons share bone names, so start with one shared capsule set in `Settings/Default.json`,
      scaled by body height; add per-character overrides only where poke-through shows.
    - Push points out with a collision radius and friction; reset the sim on character switch, on
      groom switch and on a teleport distance.
    - Done when: long hair rests on the shoulders instead of passing through, on Kioko,
      Realestate and Formal OW F3.
    - **Status (2026-12-11, branch `groom-sim`): done, fitted automatically instead of by hand.**
      `src/viewer/hair/HairColliders.js` fits the colliders when a groom loads with Simulate on
      (0.4 s on the CPU, mostly the head field); Panel → Hair → Collide with body, Thickness,
      Friction, saved in the `sim` block. Show sim guides also draws the capsules and, with the
      solver on, the simulated guides (read back from the GPU; before, it drew the rest pose).
      - **Head: a signed distance field, not a capsule.** The head mesh's skin driven by the head
        and face bones, nearest vertex per cell by jump flooding, signed by its normal; 48 cells
        along the longest side (Realestate 38×48×43, 6.4 mm cells, 0.3 MB) in the groom's file
        space, so it turns with the head. A scalp capsule (fitted inside the roots) left limp hair
        sinking half way into the skull. Points are pushed out along the field's gradient.
      - **Body: capsules along bones**, radius a percentile of the distance of the skinned
        vertices (clothes included) that bones drive, by name pattern (MetaHuman skins limbs to
        twist and corrective bones): neck, chest, neck base to each shoulder joint, upper arms.
        One shoulder capsule through both joints sat at jaw height beside the neck and squeezed
        Formal OW F3's afro into the jaw (537 µm jitter at rest); split in two it follows the
        slope of the shoulders (8 µm).
      - **The groom is never inside at rest:** each capsule stays under its nearest rest guide
        point, and each guide point keeps its rest distance from the head as its floor. Points
        over 1 mm inside the head field at rest (under an ear, in a crease) are left out; pushing
        them kept them jittering.
      - **Order and friction:** body first, head last, so hair squeezed between them ends up
        outside the head. Friction is position-based Coulomb friction (Macklin et al. 2014;
        sliding under friction × push depth stops); a plain share taken off kept tips lying on
        the skin creeping.
      - No new resets were needed: a new solver comes with every groom or character load, and
        the teleport distance was already in phase 3.
    - Results (points = guide points deeper than 1 mm inside a collider beyond their floor;
      "rope" = stiffness 0 and Keep groomed shape 0, hanging 4 s; shake as in phase 3):

      | Groom | Still at rest | Points inside at rest / during the shake | Rope, collision off: head / body | Rope, collision on |
      | --- | --- | --- | --- | --- |
      | Realestate | 29 µm | 0 / 0 | 14,923 / 0 (up to 57 mm deep) | 0 |
      | Kioko afro | 5 µm | 0 / 0 | 5,691 / 717 (68 mm) | 5 body points, up to 14 mm (squeezed, the head wins) |
      | Formal OW F3 afro | 8 µm | 0 / 0 | 5,775 / 948 (75 mm) | 0 |
      | CineMale02 hair13 | 44 µm | 0 / 0 | 8,368 / 174 (80 mm) | 0 |

      Hair at rest moves more than in phase 3 (5–44 µm against 5–10 µm a frame) where tips touch
      the skin; under a strand's width (80 µm). Hair touching the shoulders can settle in another
      place after a shake (up to 7 mm on the F3 afro, as real hair stays where it was pushed);
      Restart from groom resets it.
    - Cost (Realestate, same clocks): solver 0.153 ms with the head field and capsules, 0.062 ms
      without the field (phase 3's 0.024 ms was measured at other clocks); CPU 0.023 ms a frame.
      Inside the 0.3 ms budget.
5. **Hair-to-hair friction**
    - Splat guide velocities into a 32³ grid around the head (about 2 cm cells), then blend each
      point towards the grid velocity (Strand Viscosity). WGSL has no float atomics: splat with
      fixed-point `i32` `atomicAdd`, then normalise in a second dispatch (two extra dispatches per
      sub-step, plus a clear).
    - Done when: the afro moves as one volume instead of as separate guide clumps.

## Parameters

Scalp hair gets a Simulation group in the panel (`src/ui/Panel.js`), saved as a `sim` block inside
the shared `hair` layer of `Settings/Default.json` (one config for every character, like the rest
of the file). Per-groom overrides are a later decision, only if one set of values can't suit the
bob and the afro. Names follow Unreal's so values can be carried over from a groom asset. The
starting values are guesses to tune in phase 3.

| Parameter | Unreal name | Range | Start value |
| --- | --- | --- | --- |
| Enable | Enable Simulation | on / off | off |
| Sub-steps | Sub Steps | 1–4 | 2 |
| Iterations | Iteration Count | 1–10 | 4 |
| Gravity (m/s²) | Gravity Vector | 0–20 | 9.8 |
| Keep groomed shape | (none) | 0–1 (1 = the groom is the rest state under gravity) | 1 |
| Air drag | Air Drag | 0–1 | 0.1 |
| Stretch stiffness | Stretch Stiffness | 0–1 (share of the follow-the-leader fix; 1 = inextensible; not in the panel) | 1 |
| Bend stiffness, root / tip | Bend Stiffness + Scale curve | 0–1 per sub-step, for a 2 mm segment | 0.9 / 0.3 |
| Damping | Bend / Stretch Damping | 0–1 | 0.1 |
| Collide with body | (Physics asset) | on / off | on |
| Thickness (mm) | Collision Radius | 0–10 (capsules grow by it, up to the groom's rest pose) | 2 |
| Friction | Static / Kinetic Friction | 0–1 (Coulomb coefficient) | 0.5 |
| Hair viscosity | Strand Viscosity | 0–1 | 0.5 |
| Motion scale | Linear / Angular Velocity Scale | 0–2 | 1 |
| Reset distance (m) | Teleport Distance | 0–2 | 0.5 |

## Performance budget and testing

Target: solver under 0.3 ms and interpolation under 0.7 ms of extra GPU time per frame, with CPU
time per frame unchanged (< 0.05 ms).

- **Solver:** 2,000 guides × 16 points × 2 sub-steps × 4 iterations is about 256k constraint
  solves per frame, small for one dispatch per sub-step. Only 2,000 threads, so the pass is
  latency-bound rather than throughput-bound; still far under budget.
- **Interpolation:** the main risk. Every rendered vertex is touched in three passes (pre-pass,
  lit, shadow); the phase 2 measurement decides between the vertex-shader and compute routes.
- **Memory (vertex-shader route):** 4 guide buffers (position, previous step, rest, previous
  frame) × 16 points × 16 bytes: about 1 MB per 1,000 guides. Plus 8 bytes per strand for indices
  and weights. Bob (about 1,100 guides, 84,913 strands): about 1.8 MB. Realestate (about 1,400
  guides, 103,710 strands): about 2.2 MB.
- **Memory (compute route):** add about 40 MB per scalp groom for deformed points and their
  previous frame (Realestate), tangents included at about 50 MB.

Testing, on Kioko Groom, Realestate Groom, Formal OW F3 Groom and CineMale02 Groom (switching from
Chef F 1):

- [ ] Median GPU frame with simulation on and off, Face / Upper / Body shots, as in `claude/NOTES.md`
- [ ] Load time and `.hair` size before and after the guide sections
- [ ] Stepped motion test: stop the loop, advance `nodeFrame.frameId`, call `viewer.frame( t )`
      with fixed `t`, screenshot at rest and mid-swing
- [ ] Scripted head turn (a debug rotation on the head bone over 0.3 s): the idle clips barely move
      the head, so they alone don't show the swing
- [ ] Turntable on: hair does not fly outward
- [ ] Stability: 10 minutes of idle animation with no drift or explosion, and a character switch
      mid-swing
- [ ] `npx vite build` passes

## Risks and open questions

| Risk | Effect | Fallback |
| --- | --- | --- |
| Interpolation cost in the vertex shader | Close-ups go over budget (overdraw already dominates) | Compute pass writes deformed points once per frame (about 40 MB per groom) |
| Generated guides miss thin or stray clumps | Strands stretch between two distant guides | Match by shape as well as root, cap the weight distance, add guides where error is high |
| Blending 3 guide rotations | Strands between diverging guides shorten or kink | Blend rotations as quaternions (nlerp), cap the guide distance in phase 1 |
| Angular springs feel stiffer than Unreal's Groom Rods | Long hair looks wiry | Lower root stiffness; move to Cosserat rods (twist) as a later phase |
| Shared capsules don't fit every body | Poke-through on some characters | Per-character overrides; fit capsules to the skin mesh offline |
| TRAA ghosting during fast swings | Smears on hashed coverage | Previous-frame positions into `positionPrevious` (phase 3 scope) |
| Quantised `uvec2` points | Displaced points fall outside the stored bounding box | Apply the displacement after dequantising, in meters; grow the culling box |
| Stale head bone matrix | Roots trail the head by a frame | `updateWorldMatrix` on the head bone before the solver |

Decided:

- 60 Hz with 2 sub-steps, not Unreal's 24 Hz: at display rate 24 Hz steps would show as stutter
  even when interpolated, and the cost is small.
- Beards and long moustaches stay on their blendshape binding for now.

Open:

- Can Unreal's own simulation guides be dumped, through `FHairGroupInstance` guides or a guides
  LOD, so ours match Unreal's exactly?
- Does one shared set of simulation values suit both the bob and the afro, or do grooms need
  per-groom overrides?
