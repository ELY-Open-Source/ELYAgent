import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, "..");
const outPng = path.join(appDir, "assets", "icon.png");
const previewPng = path.resolve(appDir, "..", ".tmp", "icon-preview.png");

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
  canvas { display: block; }
</style>
</head>
<body>
<canvas id="c" width="1024" height="1024"></canvas>
<script>
// Pure JS HTML5 Canvas 2D renderer for Ely AI Agent App Icon (1024x1024)
function drawElyIcon(ctx, size) {
  const S = size;
  const cx = S / 2;
  const cy = S / 2;

  ctx.save();
  ctx.clearRect(0, 0, S, S);

  // Superellipse (macOS continuous squircle) path helper
  function squirclePath(x, y, w, h, n = 5.0) {
    const rx = w / 2;
    const ry = h / 2;
    const mx = x + rx;
    const my = y + ry;
    const steps = 180;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * Math.PI * 2;
      const ct = Math.cos(t);
      const st = Math.sin(t);
      const px = mx + Math.sign(ct) * Math.pow(Math.abs(ct), 2 / n) * rx;
      const py = my + Math.sign(st) * Math.pow(Math.abs(st), 2 / n) * ry;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  const pad = S * 0.078; // ~80px optical macOS/Windows margin on 1024
  const box = S - pad * 2;

  // 1. Soft multi-pass ambient + contact shadow beneath chassis
  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.42)";
  ctx.shadowBlur = S * 0.042;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = S * 0.018;
  squirclePath(pad, pad, box, box);
  ctx.fillStyle = "#0B0C0E";
  ctx.fill();
  ctx.restore();

  // 2. Clip to main anodized obsidian squircle chassis
  ctx.save();
  squirclePath(pad, pad, box, box);
  ctx.clip();

  // Base directional studio gradient
  const baseGrad = ctx.createLinearGradient(pad, pad, pad + box, pad + box);
  baseGrad.addColorStop(0.0, "#202228");
  baseGrad.addColorStop(0.32, "#131519");
  baseGrad.addColorStop(0.72, "#0D0E11");
  baseGrad.addColorStop(1.0, "#090A0C");
  ctx.fillStyle = baseGrad;
  ctx.fillRect(pad, pad, box, box);

  // Subtle top-left studio key-light dome
  const keyLight = ctx.createRadialGradient(
    pad + box * 0.22, pad + box * 0.16, 0,
    pad + box * 0.28, pad + box * 0.22, box * 0.78
  );
  keyLight.addColorStop(0.0, "rgba(247, 246, 242, 0.10)");
  keyLight.addColorStop(0.45, "rgba(247, 246, 242, 0.03)");
  keyLight.addColorStop(1.0, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = keyLight;
  ctx.fillRect(pad, pad, box, box);

  // Subtle warm vermilion bounce glow from AI core
  const warmBounce = ctx.createRadialGradient(
    cx + S * 0.08, cy + S * 0.02, S * 0.02,
    cx + S * 0.05, cy + S * 0.04, box * 0.62
  );
  warmBounce.addColorStop(0.0, "rgba(255, 68, 0, 0.24)");
  warmBounce.addColorStop(0.45, "rgba(247, 66, 0, 0.08)");
  warmBounce.addColorStop(1.0, "rgba(247, 66, 0, 0)");
  ctx.fillStyle = warmBounce;
  ctx.fillRect(pad, pad, box, box);

  // 3. Procedural per-pixel anodized micro-grain (Canvas ImageData)
  const grainCanvas = document.createElement("canvas");
  grainCanvas.width = 256;
  grainCanvas.height = 256;
  const gctx = grainCanvas.getContext("2d");
  const img = gctx.createImageData(256, 256);
  let seed = 133791;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const v = (seed >>> 24) & 0xff;
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 10; // ultra-fine anodized texture
  }
  gctx.putImageData(img, 0, 0);
  ctx.save();
  ctx.globalCompositeOperation = "overlay";
  const pat = ctx.createPattern(grainCanvas, "repeat");
  ctx.fillStyle = pat;
  ctx.fillRect(pad, pad, box, box);
  ctx.restore();

  // 4. Orthographic blueprint micro-grid with radial mask
  const gridCanvas = document.createElement("canvas");
  gridCanvas.width = S;
  gridCanvas.height = S;
  const gr = gridCanvas.getContext("2d");
  const step = S / 16; // 64px pitch
  gr.strokeStyle = "rgba(247, 246, 242, 0.065)";
  gr.lineWidth = Math.max(1, S * 0.0014);
  for (let x = pad; x <= pad + box; x += step) {
    gr.beginPath();
    gr.moveTo(x, pad);
    gr.lineTo(x, pad + box);
    gr.stroke();
  }
  for (let y = pad; y <= pad + box; y += step) {
    gr.beginPath();
    gr.moveTo(pad, y);
    gr.lineTo(pad + box, y);
    gr.stroke();
  }
  gr.globalCompositeOperation = "destination-in";
  const gridMask = gr.createRadialGradient(cx, cy, S * 0.10, cx, cy, box * 0.56);
  gridMask.addColorStop(0, "rgba(0,0,0,0.95)");
  gridMask.addColorStop(0.7, "rgba(0,0,0,0.45)");
  gridMask.addColorStop(1, "rgba(0,0,0,0)");
  gr.fillStyle = gridMask;
  gr.fillRect(0, 0, S, S);
  ctx.drawImage(gridCanvas, 0, 0);

  // 5. Four orthographic corner registration marks
  const regOffset = pad + box * 0.095;
  const regLen = S * 0.022;
  ctx.save();
  ctx.strokeStyle = "rgba(247, 246, 242, 0.22)";
  ctx.lineWidth = S * 0.0028;
  ctx.lineCap = "square";
  const corners = [
    [regOffset, regOffset, 1, 1],
    [S - regOffset, regOffset, -1, 1],
    [regOffset, S - regOffset, 1, -1],
    [S - regOffset, S - regOffset, -1, -1],
  ];
  for (const [x, y, dx, dy] of corners) {
    ctx.beginPath();
    ctx.moveTo(x, y + dy * regLen);
    ctx.lineTo(x, y);
    ctx.lineTo(x + dx * regLen, y);
    ctx.stroke();
  }
  ctx.restore();

  // 6. Recessed machined circular optical / instrument well
  const wellR = S * 0.348;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, wellR, 0, Math.PI * 2);
  const wellGrad = ctx.createRadialGradient(
    cx - wellR * 0.25, cy - wellR * 0.28, wellR * 0.05,
    cx, cy, wellR
  );
  wellGrad.addColorStop(0.0, "#15171C");
  wellGrad.addColorStop(0.68, "#0E1014");
  wellGrad.addColorStop(1.0, "#090A0D");
  ctx.fillStyle = wellGrad;
  ctx.fill();

  // Machined inner well bevel ring
  const ringGrad = ctx.createLinearGradient(cx - wellR, cy - wellR, cx + wellR, cy + wellR);
  ringGrad.addColorStop(0.0, "rgba(0, 0, 0, 0.85)");
  ringGrad.addColorStop(0.45, "rgba(255, 255, 255, 0.06)");
  ringGrad.addColorStop(1.0, "rgba(247, 246, 242, 0.22)");
  ctx.strokeStyle = ringGrad;
  ctx.lineWidth = S * 0.006;
  ctx.stroke();
  ctx.restore();

  // 7. Calibrated radial dial ticks around the instrument ring
  const tickR1 = wellR + S * 0.016;
  ctx.save();
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2 - Math.PI / 2;
    const major = i % 15 === 0;
    const mid = i % 5 === 0;
    const len = major ? S * 0.022 : mid ? S * 0.013 : S * 0.007;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * tickR1, cy + Math.sin(a) * tickR1);
    ctx.lineTo(cx + Math.cos(a) * (tickR1 + len), cy + Math.sin(a) * (tickR1 + len));
    ctx.strokeStyle = major
      ? "rgba(247, 246, 242, 0.34)"
      : mid
      ? "rgba(247, 246, 242, 0.16)"
      : "rgba(247, 246, 242, 0.08)";
    ctx.lineWidth = major ? S * 0.0032 : S * 0.0018;
    ctx.stroke();
  }
  ctx.restore();

  // 8. Luminous orbital telemetry arc + Swarm micro-satellites
  const orbitR = wellR - S * 0.028;
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  // Soft vermilion energy arc on the right hemisphere
  ctx.beginPath();
  ctx.arc(cx, cy, orbitR, -Math.PI * 0.34, Math.PI * 0.34);
  const arcGrad = ctx.createLinearGradient(cx, cy - orbitR, cx, cy + orbitR);
  arcGrad.addColorStop(0.0, "rgba(255, 68, 0, 0.0)");
  arcGrad.addColorStop(0.32, "rgba(255, 92, 24, 0.72)");
  arcGrad.addColorStop(0.5, "rgba(255, 162, 92, 0.95)");
  arcGrad.addColorStop(0.68, "rgba(255, 92, 24, 0.72)");
  arcGrad.addColorStop(1.0, "rgba(255, 68, 0, 0.0)");
  ctx.strokeStyle = arcGrad;
  ctx.lineWidth = S * 0.008;
  ctx.lineCap = "round";
  ctx.shadowColor = "rgba(255, 68, 0, 0.85)";
  ctx.shadowBlur = S * 0.025;
  ctx.stroke();

  // Subtle cool-titanium counter arc on left
  ctx.beginPath();
  ctx.arc(cx, cy, orbitR, Math.PI * 0.72, Math.PI * 1.28);
  ctx.strokeStyle = "rgba(247, 246, 242, 0.18)";
  ctx.lineWidth = S * 0.0035;
  ctx.shadowBlur = 0;
  ctx.stroke();
  ctx.restore();

  // Swarm satellite nodes (2 subtle precision dots on the orbital ring)
  const satellites = [
    { angle: -Math.PI * 0.24, r: S * 0.011, color: "#FF6A2B", glow: "rgba(255, 68, 0, 0.85)" },
    { angle: Math.PI * 0.24, r: S * 0.009, color: "#F7F6F2", glow: "rgba(247, 246, 242, 0.55)" },
  ];
  for (const sat of satellites) {
    const sx = cx + Math.cos(sat.angle) * orbitR;
    const sy = cy + Math.sin(sat.angle) * orbitR;
    ctx.save();
    ctx.shadowColor = sat.glow;
    ctx.shadowBlur = S * 0.022;
    ctx.beginPath();
    ctx.arc(sx, sy, sat.r, 0, Math.PI * 2);
    ctx.fillStyle = sat.color;
    ctx.fill();
    ctx.restore();
  }

  // 9. CENTERPIECE: Sculpted Orthographic "E" + Incandescent AI Agent Core
  // Geometry proportioned for ultra-crisp legibility even at 32px!
  const ex = cx - S * 0.175;       // left edge of E
  const barW = S * 0.315;          // top/bottom horizontal width
  const barH = S * 0.074;          // stroke thickness
  const spineW = S * 0.078;        // vertical spine width
  const topY = cy - S * 0.172;     // top bar y
  const botY = cy + S * 0.172 - barH; // bottom bar y
  const midY = cy - barH * 0.5;    // center conduit y
  const cham = S * 0.018;          // precision 45-degree chamfer

  // Volumetric vermilion core glow BEHIND the E bars so light wraps around them
  const coreX = cx + S * 0.125;
  const coreY = cy;
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  const bloom1 = ctx.createRadialGradient(coreX, coreY, S * 0.01, coreX, coreY, S * 0.27);
  bloom1.addColorStop(0.0, "rgba(255, 130, 56, 0.72)");
  bloom1.addColorStop(0.28, "rgba(255, 68, 0, 0.36)");
  bloom1.addColorStop(0.62, "rgba(247, 66, 0, 0.10)");
  bloom1.addColorStop(1.0, "rgba(247, 66, 0, 0.0)");
  ctx.fillStyle = bloom1;
  ctx.beginPath();
  ctx.arc(coreX, coreY, S * 0.27, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Helper: chamfered industrial bar
  function drawChamferBar(x, y, w, h, cTL, cTR, cBR, cBL) {
    ctx.beginPath();
    ctx.moveTo(x + cTL, y);
    ctx.lineTo(x + w - cTR, y);
    ctx.lineTo(x + w, y + cTR);
    ctx.lineTo(x + w, y + h - cBR);
    ctx.lineTo(x + w - cBR, y + h);
    ctx.lineTo(x + cBL, y + h);
    ctx.lineTo(x, y + h - cBL);
    ctx.lineTo(x, y + cTL);
    ctx.closePath();
  }

  // Sculpted machined alabaster/titanium C-bracket (spine + top + bottom bars)
  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.62)";
  ctx.shadowBlur = S * 0.032;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = S * 0.016;

  // Build unified geometric E-frame path (spine + top arm + bottom arm)
  ctx.beginPath();
  ctx.moveTo(ex + cham, topY);
  ctx.lineTo(ex + barW - cham, topY);
  ctx.lineTo(ex + barW, topY + cham);
  ctx.lineTo(ex + barW, topY + barH - cham * 0.5);
  ctx.lineTo(ex + barW - cham * 0.5, topY + barH);
  ctx.lineTo(ex + spineW, topY + barH);
  ctx.lineTo(ex + spineW, botY);
  ctx.lineTo(ex + barW - cham * 0.5, botY);
  ctx.lineTo(ex + barW, botY + cham * 0.5);
  ctx.lineTo(ex + barW, botY + barH - cham);
  ctx.lineTo(ex + barW - cham, botY + barH);
  ctx.lineTo(ex + cham, botY + barH);
  ctx.lineTo(ex, botY + barH - cham);
  ctx.lineTo(ex, topY + cham);
  ctx.closePath();

  const metalGrad = ctx.createLinearGradient(ex, topY, ex + barW, botY + barH);
  metalGrad.addColorStop(0.0, "#FFFFFF");
  metalGrad.addColorStop(0.28, "#F4F2EC");
  metalGrad.addColorStop(0.68, "#D9D7CE");
  metalGrad.addColorStop(1.0, "#B8B5AA");
  ctx.fillStyle = metalGrad;
  ctx.fill();
  ctx.restore();

  // Warm vermilion bounce reflection on the inner right faces of the E-frame
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ex + cham, topY);
  ctx.lineTo(ex + barW - cham, topY);
  ctx.lineTo(ex + barW, topY + cham);
  ctx.lineTo(ex + barW, topY + barH - cham * 0.5);
  ctx.lineTo(ex + barW - cham * 0.5, topY + barH);
  ctx.lineTo(ex + spineW, topY + barH);
  ctx.lineTo(ex + spineW, botY);
  ctx.lineTo(ex + barW - cham * 0.5, botY);
  ctx.lineTo(ex + barW, botY + cham * 0.5);
  ctx.lineTo(ex + barW, botY + barH - cham);
  ctx.lineTo(ex + barW - cham, botY + barH);
  ctx.lineTo(ex + cham, botY + barH);
  ctx.lineTo(ex, botY + barH - cham);
  ctx.lineTo(ex, topY + cham);
  ctx.closePath();
  ctx.clip();

  const bounceOnMetal = ctx.createRadialGradient(coreX, coreY, S * 0.02, coreX, coreY, S * 0.26);
  bounceOnMetal.addColorStop(0.0, "rgba(255, 88, 24, 0.42)");
  bounceOnMetal.addColorStop(0.55, "rgba(255, 68, 0, 0.14)");
  bounceOnMetal.addColorStop(1.0, "rgba(255, 68, 0, 0)");
  ctx.fillStyle = bounceOnMetal;
  ctx.fillRect(ex, topY, barW, botY + barH - topY);

  // Top-edge specular machined highlight
  ctx.strokeStyle = "rgba(255, 255, 255, 0.72)";
  ctx.lineWidth = S * 0.004;
  ctx.beginPath();
  ctx.moveTo(ex + cham, topY + S * 0.002);
  ctx.lineTo(ex + barW - cham, topY + S * 0.002);
  ctx.stroke();
  ctx.restore();

  // 10. Middle Energy Conduit + Autonomous AI Core Node (Signal Vermilion #FF4400)
  // Sleek glowing vermilion middle bar of the "E" with incandescent AI core diamond/orb
  const midX = ex + spineW + S * 0.036;
  const midW = (ex + barW) - midX + S * 0.038;
  const midH = barH * 0.92;
  const midTop = cy - midH / 2;

  ctx.save();
  ctx.shadowColor = "rgba(255, 68, 0, 0.75)";
  ctx.shadowBlur = S * 0.042;
  ctx.shadowOffsetY = S * 0.008;
  drawChamferBar(midX, midTop, midW, midH, cham * 0.7, cham * 0.9, cham * 0.9, cham * 0.7);
  const coreBarGrad = ctx.createLinearGradient(midX, midTop, midX + midW, midTop + midH);
  coreBarGrad.addColorStop(0.0, "#FF6E24");
  coreBarGrad.addColorStop(0.45, "#FF4400");
  coreBarGrad.addColorStop(1.0, "#D93300");
  ctx.fillStyle = coreBarGrad;
  ctx.fill();
  ctx.restore();

  // Incandescent specular hot-spot inside the vermilion AI core bar
  ctx.save();
  drawChamferBar(midX, midTop, midW, midH, cham * 0.7, cham * 0.9, cham * 0.9, cham * 0.7);
  ctx.clip();
  const hotSpot = ctx.createRadialGradient(
    midX + midW * 0.72, cy - midH * 0.12, S * 0.004,
    midX + midW * 0.68, cy, midW * 0.58
  );
  hotSpot.addColorStop(0.0, "rgba(255, 246, 232, 0.92)");
  hotSpot.addColorStop(0.28, "rgba(255, 168, 86, 0.58)");
  hotSpot.addColorStop(0.7, "rgba(255, 68, 0, 0.0)");
  ctx.fillStyle = hotSpot;
  ctx.fillRect(midX, midTop, midW, midH);

  // Crisp top specular edge on the vermilion actuator key
  ctx.strokeStyle = "rgba(255, 224, 196, 0.65)";
  ctx.lineWidth = S * 0.0035;
  ctx.beginPath();
  ctx.moveTo(midX + cham * 0.7, midTop + S * 0.002);
  ctx.lineTo(midX + midW - cham * 0.9, midTop + S * 0.002);
  ctx.stroke();
  ctx.restore();

  // Four-point precision AI spark etched in pure incandescent white at the core focal point
  const sparkX = midX + midW * 0.74;
  const sparkY = cy;
  const sparkR = midH * 0.34;
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  ctx.shadowColor = "rgba(255, 230, 200, 0.95)";
  ctx.shadowBlur = S * 0.018;
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    const r = i % 2 === 0 ? sparkR : sparkR * 0.32;
    const px = sparkX + Math.cos(a) * r;
    const py = sparkY + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = "#FFF9F2";
  ctx.fill();
  ctx.restore();

  // 11. Precision machined metallic outer bevel rim on the squircle chassis
  ctx.save();
  squirclePath(pad + S * 0.002, pad + S * 0.002, box - S * 0.004, box - S * 0.004);
  const rimGrad = ctx.createLinearGradient(pad, pad, pad + box, pad + box);
  rimGrad.addColorStop(0.0, "rgba(255, 255, 255, 0.34)");
  rimGrad.addColorStop(0.28, "rgba(247, 246, 242, 0.12)");
  rimGrad.addColorStop(0.65, "rgba(255, 255, 255, 0.04)");
  rimGrad.addColorStop(1.0, "rgba(255, 110, 48, 0.24)");
  ctx.strokeStyle = rimGrad;
  ctx.lineWidth = S * 0.005;
  ctx.stroke();
  ctx.restore();

  ctx.restore(); // end squircle clip
  ctx.restore();
}

const mainCanvas = document.getElementById("c");
const ctx = mainCanvas.getContext("2d");
drawElyIcon(ctx, 1024);

// Build contact sheet (1024 hero + light/dark Dock size checks: 128, 64, 32)
const sheet = document.createElement("canvas");
sheet.width = 1280;
sheet.height = 720;
const sctx = sheet.getContext("2d");
sctx.fillStyle = "#E6E4DE";
sctx.fillRect(0, 0, 1280, 360);
sctx.fillStyle = "#141518";
sctx.fillRect(0, 360, 1280, 360);

// Draw 256px hero on light & dark
sctx.drawImage(mainCanvas, 64, 52, 256, 256);
sctx.drawImage(mainCanvas, 64, 412, 256, 256);
// Draw 128, 64, 48, 32 sizes on light & dark
const sizes = [128, 64, 48, 32];
let ox = 400;
for (const sz of sizes) {
  sctx.drawImage(mainCanvas, ox, 180 - sz / 2, sz, sz);
  sctx.drawImage(mainCanvas, ox, 540 - sz / 2, sz, sz);
  ox += sz + 64;
}

const out = document.createElement("pre");
out.id = "ely-icon-json";
out.textContent = JSON.stringify({
  icon: mainCanvas.toDataURL("image/png"),
  preview: sheet.toDataURL("image/png"),
});
document.body.appendChild(out);
</script>
</body>
</html>`;

const chromePaths = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
];
const chrome = chromePaths.find((p) => fs.existsSync(p));
if (!chrome) {
  console.error("Chrome/Edge not found for JS Canvas rendering.");
  process.exit(1);
}

fs.mkdirSync(path.dirname(outPng), { recursive: true });
fs.mkdirSync(path.dirname(previewPng), { recursive: true });

const tmpHtml = path.resolve(appDir, "..", ".tmp", "gen-icon.html");
fs.writeFileSync(tmpHtml, html, "utf-8");

const dom = execFileSync(
  chrome,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--dump-dom",
    `file://${tmpHtml.replace(/\\/g, "/")}`,
  ],
  { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024, timeout: 30000 }
);

const match = dom.match(/<pre id="ely-icon-json">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error("Failed to extract canvas PNG data from DOM.");
  process.exit(1);
}
const data = JSON.parse(match[1]);
fs.writeFileSync(outPng, Buffer.from(data.icon.replace(/^data:image\/png;base64,/, ""), "base64"));
fs.writeFileSync(previewPng, Buffer.from(data.preview.replace(/^data:image\/png;base64,/, ""), "base64"));
fs.rmSync(tmpHtml, { force: true });
console.log(`Generated JS Canvas icon: ${outPng} (${fs.statSync(outPng).size} bytes)`);
console.log(`Generated preview sheet: ${previewPng}`);

