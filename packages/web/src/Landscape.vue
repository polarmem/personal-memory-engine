<script setup lang="ts">
// A small intaglio landscape: each engraved line interpolates two ridgelines.
// SVG only. No remote imagery, no animation loop or canvas redraw.
const ridges = [
  [342, 330, 311, 329, 290, 308, 264, 255, 231, 256, 225, 211, 229, 193, 167, 155, 126],
  [182, 187, 169, 204, 223, 218, 268, 282, 291, 315, 303, 348, 358, 365, 346, 335, 311],
  [349, 323, 338, 356, 362, 347, 367, 376, 352, 330, 336, 317, 294, 301, 248, 261, 269],
  [267, 288, 278, 305, 323, 348, 401, 409, 423, 416, 464, 467, 454, 462, 505, 486, 482],
  [503, 464, 472, 510, 512, 487, 485, 502, 459, 442, 454, 396, 409, 420, 360, 351, 312],
  [391, 397, 448, 421, 453, 490, 496, 544, 521, 541, 564, 542, 536, 563, 538, 570, 568],
  [649, 642, 640, 616, 603, 584, 596, 565, 580, 565, 541, 558, 555, 539, 502, 479, 440],
];
function engraving(row: number[], layer: number, t: number) {
  const points = row.map((y, i) => y + 242*t + (13*Math.cos(i*1.7+layer) + 20*Math.sin(i+layer))*Math.sin(t*Math.PI));
  let d = 'M0 '+points[0];
  for (let i = 1; i < points.length; i++) {
    const a = points[i-1]!;
    const b = points[i]!;
    const u = a + (b - (points[i-2] ?? a))/6;
    const v = b - ((points[i+1] ?? b)-a)/6;
    d += ' C'+(i*50-34)+' '+u.toFixed(1)+' '+(i*50-16)+' '+v.toFixed(1)+' '+i*50+' '+b.toFixed(1);
  }
  return d;
}
const layers = ridges.map((row, i) => ({
  body: engraving(row,i,0) + ' V680H0 Z',
  strokes: Array.from({ length: 32 }, (_,j) => engraving(row,i,(j+1)/32)).join(' '),
}));
</script>

<template>
  <svg viewBox="0 0 800 640" aria-hidden="true" preserveAspectRatio="none" class="landscape">
    <circle cx="540" cy="134" r="74" fill="var(--copper)" opacity=".9" />
    <path d="M255 191Q263 189 270 195Q276 185 284 185 M306 167q7 0 10 4q7-8 14-7 M323 199q6 0 11 4q5-7 11-7"
      stroke="currentColor" stroke-width="2" fill="none" />
    <g v-for="(layer, i) in layers" :key="i">
      <path :d="layer.body" :fill="'var(--hill-'+i+')'" />
      <path :d="layer.strokes" fill="none" stroke="var(--grain)" stroke-width="1.1" />
    </g>
  </svg>
</template>

<style scoped>
.landscape {
  width:100%; display:block; color:#28493e;
  --hill-0:#c4d5cb; --hill-1:#9ebfb0; --hill-2:#7ca594; --hill-3:#4e8274;
  --hill-4:#30685e; --hill-5:#155247; --hill-6:#093c34; --grain:#eff6e734;
}
[data-theme="dark"] .landscape {
  color:#a2bfaf;
  --hill-0:#29433e; --hill-1:#31524b; --hill-2:#366157; --hill-3:#244d48;
  --hill-4:#133d37; --hill-5:#0d302d; --hill-6:#082623; --grain:#afdbbe24;
}
</style>
