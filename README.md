[![Node.js CI](https://github.com/valette/eduAnat2/actions/workflows/node.js.yml/badge.svg)](https://github.com/valette/eduAnat2/actions/workflows/node.js.yml)

EduAnat2
======
<p align="center">
  <img src="https://www.creatis.insa-lyon.fr/~valette/public/project/eduanat2/featured_hu8684937c3e81b81cc700f0e8c08ddf0b_175994_720x2500_fit_q75_h2_lanczos.webp">
</p>

Eduanat2 allows easy visualization of medical images, ideal for teaching life sciences at school. Based on [qooxdoo](https://www.qooxdoo.org/), [THREE.js](https://threejs.org/), [DESK](https://github.com/valette/desk) and [electron.js for the desktop version](https://electronjs.org/), Eduanat2 has been developed with ease of use as a primary objective, in cooperation with the [French Institute for Education (IFE)](http://acces.ens-lyon.fr/acces/thematiques/neurosciences/outils-numeriques/eduanat2-et-anapeda).

### Online version ###
A feature-complete online version is available here:
[http://acces.ens-lyon.fr/logiciels/EduAnat2Online/](http://acces.ens-lyon.fr/logiciels/EduAnat2Online/)

### Desktop version ###
Desktop versions for all major platforms (Linux, Windows, Mac) are available here:
[http://acces.ens-lyon.fr/acces/thematiques/neurosciences/outils-numeriques/eduanat2-et-anapeda/logiciel-anat2](http://acces.ens-lyon.fr/acces/thematiques/neurosciences/outils-numeriques/eduanat2-et-anapeda/logiciel-anat2)

### Dependencies ###
To build EduAnat2 on your computer, you need:
* git
* node.js

### How to build
```
git clone https://github.com/valette/eduAnat2
cd eduAnat2
npm install
npm run build
```

(Release bundles with the silent shim: `npm run qooxdoo:release && npm run tauri build`.)

### Porting notes ###
EduAnat2's desktop shell is Tauri v2 (it was ported from Electron). The frontend
runs unmodified in the system webview behind a browser shim that emulates the
Electron renderer API. See [docs/ELECTRON-TO-TAURI.md](docs/ELECTRON-TO-TAURI.md)
for the architecture, build chains and a recipe for porting other desk-ui apps
from Electron to Tauri.

### License ###

CeCILL-B (BSD-compatible), if you use this code for academic purposes, please cite this article:

[Link to PDF](http://hal.archives-ouvertes.fr/hal-00732335) H. Jacinto, R. Kéchichan, M. Desvignes, R. Prost, and S. Valette, "A Web Interface for 3D Visualization and Interactive Segmentation of Medical Images", 17th International Conference on 3D Web Technology (Web 3D 2012), Los-Angeles, USA, pp. 51-58, 2012

Copyright (c) CNRS, INSA-Lyon, UCBL, INSERM

