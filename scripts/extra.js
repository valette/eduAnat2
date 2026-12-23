#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const time = String(Math.floor(Date.now() / 1000));
for (const outPath of ["compiled/source", "compiled/build", "compiled/dist"]) {
  fs.copyFileSync("package.json", path.join(outPath, "package.json"));
  const indexPath = path.join(outPath, "index.html");
  if (fs.existsSync(indexPath)) {
    const html = fs.readFileSync(indexPath, "utf8").replace(/\$\{compileTime\}/g, time);
    fs.writeFileSync(indexPath, html, "utf8");
  }
}
