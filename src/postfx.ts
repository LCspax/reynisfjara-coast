/**
 * Full-screen underwater post pass.
 *
 * The water optics, the fog and the caustics are all per-material; this pass only
 * adds the screen-space part that cannot be done per fragment: when the eye is
 * below the surface the whole frame refracts through the moving water, and red /
 * blue disperse differently. Above water it is a straight copy.
 *
 * NOTE ON SCREEN-SPACE REFLECTION
 * The sea's mirror lives in the water shader (beach/waterShader.ts), where the
 * wave normal and the Fresnel term are, not here: it needs those per fragment.
 * This pass stays a copy above water and the underwater refraction below it.
 */
export const underwaterPostFragmentShader = /* glsl */ `
precision highp float;

varying vec2 vUv;

uniform sampler2D uScene;
uniform float uUnderwater;
uniform float uTime;
uniform vec2  uResolution;

float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

void main() {
  vec2 uv = vUv;

  if (uUnderwater < 0.5) {
    gl_FragColor = texture2D(uScene, uv);
    return;
  }

  // Crossing swell fronts + fine chop. A cheap screen-space refraction: it moves
  // the whole view, which is what actually sells "the eye is under water".
  vec2 wob;
  wob.x = sin(uv.y * 46.0 + uTime * 1.7) * 0.60
        + sin(uv.y * 21.0 - uTime * 1.1 + 1.7) * 0.40;
  wob.y = cos(uv.x * 39.0 - uTime * 1.4) * 0.60
        + cos(uv.x * 27.0 + uTime * 0.9 + 2.3) * 0.40;
  wob += (vec2(vnoise(uv * 14.0 + uTime * 0.25),
              vnoise(uv * 14.0 + 7.0 - uTime * 0.22)) - 0.5) * 0.80;

  // stronger near the frame edge, where the view ray is longest
  float edge = smoothstep(0.05, 0.65, length(uv - 0.5));
  uv += wob * vec2(0.0032, 0.0024) * (0.45 + 0.55 * edge);
  uv = clamp(uv, 0.001, 0.999);

  // dispersion: red and blue are refracted slightly differently
  vec2 d = uv - 0.5;
  vec2 ca = d * (0.0020 + 0.0060 * length(d));
  vec3 col;
  col.r = texture2D(uScene, uv + ca).r;
  col.g = texture2D(uScene, uv).g;
  col.b = texture2D(uScene, uv - ca).b;
  gl_FragColor = vec4(col, 1.0);
}
`;
