// Upscale + cheap bloom + tonemap + vignette + damage tint, onto the swapchain.
// Prepended with ygg-engine's FULLSCREEN_VS (vs, VO) and TONEMAP (aces, to_srgb).

struct Post {
  resolution: vec2f, // output size in px
  damage: f32,       // 0..1 red edge flash
  boost: f32,        // 0..1 afterburner (radial streak)
};

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> P: Post;

fn bright(uv: vec2f) -> vec3f {
  let c = textureSampleLevel(src, samp, uv, 0.0).rgb;
  return max(c - vec3f(1.2), vec3f(0.0));
}

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  var col = textureSampleLevel(src, samp, uv, 0.0).rgb;

  // two-ring bloom on the (already low-res) scene texture
  let texel = 1.0 / vec2f(textureDimensions(src));
  var bloom = vec3f(0.0);
  for (var i = 0; i < 8; i++) {
    let a = f32(i) * 0.785398 + 0.39;
    let dir = vec2f(cos(a), sin(a));
    bloom += bright(uv + dir * texel * 3.0) * 0.6;
    bloom += bright(uv + dir * texel * 9.0) * 0.4;
    bloom += bright(uv + dir * texel * 20.0) * 0.25;
  }
  col += bloom * (1.0 / 8.0) * 0.6;

  col = aces(col * 0.9);

  let q = uv - 0.5;
  let vig = 1.0 - dot(q, q) * 0.7;
  col *= vig;

  let edge = smoothstep(0.2, 0.75, length(q * vec2f(1.0, 0.8)));
  col = mix(col, vec3f(0.9, 0.05, 0.02), edge * P.damage * 0.7);

  col = to_srgb(col);
  return vec4f(col, 1.0);
}
