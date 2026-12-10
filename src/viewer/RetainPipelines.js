/**
 * Keeps compiled render pipelines alive after nothing draws with them any more.
 *
 * three releases a pipeline, and its shader programs, as soon as the last object using it goes:
 * on every character switch, all of the old character's. The next character then creates them
 * again, and the GPU driver compiles every one of them in the first frame, even when the shader
 * code is identical (1–2 s for the groom characters, mostly the strand hair). While the old
 * pipelines are still alive, an identical new one costs nothing: the first frame of a character
 * seen before (or one sharing its shaders) dropped to ~10–40 ms.
 *
 * Shader programs are kept for the session (one per distinct shader code: their number is bounded,
 * as long as the code is stable, see MultiInfluenceSkinning). Unused pipelines are kept up to
 * `limit`, the oldest released first: a switch leaves ~30 behind (three keys a morphed mesh's
 * pipeline by its geometry, so those are new each load), so the default covers the last ~10 loads.
 */
export function retainPipelines( renderer, limit = 300 ) {

	const pipelines = renderer._pipelines;
	if ( ! pipelines ) return;

	const release = pipelines._releasePipeline;
	const idle = new Set(); // unused pipelines, oldest first

	pipelines._releasePipeline = function ( pipeline ) {

		idle.delete( pipeline );
		idle.add( pipeline );

		while ( idle.size > limit ) {

			const oldest = idle.values().next().value;
			idle.delete( oldest );
			if ( oldest.usedTimes === 0 ) release.call( this, oldest ); // else it was taken up again

		}

	};

	pipelines._releaseProgram = function () {};

}
