/**
 * Startup state of the viewer (what you see before touching the panel).
 * Skin look defaults live in materials/SkinMaterial.js (skinParams), because
 * lighting presets without their own `skin` block reset to those values.
 */
export const DEFAULTS = {
	lightPreset: 'portrait',
	idleAnimation: 'MetaHuman Idle', // file name in /Animations (FBX or glTF), retargeted by bone name
	lightRotation: - 33, // degrees
	floorShadow: 0.29,
	turntableSpeed: - 17, // deg/s (turntable itself starts off)
	quality: 'high',
	skinNormalStrength: 1, // pore detail at full strength already; more made the skin crunchy
	post: {
		ao: 'gtao', // AO on indirect light only (SSGI's composite also darkens direct light and highlights)
		contactShadows: true,
		bloom: true,
		dof: true,
		sharpen: true,
		vignette: true,
		grain: true
	},
	postUniforms: {
		focalLength: 0.31, // DoF range
		vignette: 0.28,
		grain: 0.024
	}
};
