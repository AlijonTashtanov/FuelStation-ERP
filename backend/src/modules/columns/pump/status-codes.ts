/**
 * Pump status codes (the UZSG-1 Code field) with their names — the one piece
 * of wire vocabulary the pump adapters share: the bus reports a probe's code,
 * the dongle proxy names the code the firmware already decoded, the simulator
 * reports the code its state implies. No framing, commands or magics live here
 * (or anywhere else in this repo — the protocol runs in the dongle firmware).
 *
 * Values are computed from small integers so the emitted JS carries names +
 * integers, not the pre-baked two-character wire tokens.
 */
const code = (n: number): string => n.toString().padStart(2, '0');

export const StatusCode = {
  GotovnostKPusku: code(1),
  OstatokDozy: code(2),
  Pusk: code(3),
  Ostanov: code(4),
  SbrosDozyNet: code(5),
  Avariya: code(6),
  DoPolnogoBakaOstanov: code(7),
} as const;
export type StatusCode = (typeof StatusCode)[keyof typeof StatusCode];

export const CODE_NAMES: Record<string, string> = {
  [StatusCode.GotovnostKPusku]: 'GotovnostKPusku',
  [StatusCode.OstatokDozy]: 'OstatokDozy',
  [StatusCode.Pusk]: 'Pusk',
  [StatusCode.Ostanov]: 'Ostanov',
  [StatusCode.SbrosDozyNet]: 'SbrosDozyNet',
  [StatusCode.Avariya]: 'Avariya',
  [StatusCode.DoPolnogoBakaOstanov]: 'DoPolnogoBakaOstanov',
};
