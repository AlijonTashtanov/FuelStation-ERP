# dongle-fw — board firmware images shipped with the edge app

Drop the released `.pbfw` images here before `build.ps1`; it copies every `*.pbfw` into
`src-tauri/resources/dongle-fw/`, so they travel inside the NSIS installer / OTA update and
land next to `azs-edge.exe` on every monoblock. The backend (`DongleFirmwareService`) reads
that folder at start-up, keeps the newest image per chip and updates each connected board that
reports capability bit 11 (`FW_UPDATE`) and an older version — automatically at the next clean
idle, one board at a time, with a manual "Yangilash" in Settings as the fallback.

- One image per chip, named like `pult-bridge-f401-0.11.pbfw`; several versions may sit here,
  the newest wins. Chips: `F401` (INFO.board 3), `F411` (2).
- Built in `../azs-erp-firmware-hybrid` with the **production** keys:
  `node tools/pbfw.js build --chip F401 --ver 0.11 --in boards/f401/build/pult-bridge-f401.bin --keys <offline keys> --out pult-bridge-f401-0.11.pbfw`.
  An image built with the TEST keys is refused by a production board (its boot holds the
  production public key) — the tool marks such builds and refuses them without `--allow-test-keys`.
- The edge never verifies or decrypts an image: the bundle it came in is minisign-verified,
  and the board verifies the Ed25519 signature itself before anything is installed.
- `*.pbfw` files are not committed (see `.gitignore`); this README is, so the folder always
  exists for the bundler.

Contract: `../azs-erp-firmware-hybrid/boot/f4/core/pbfw.h`, `docs/PROTOCOL-A5.md` §19.
