import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Box, Button, Callout, Dialog, Flex, Select, Spinner, Text } from '@radix-ui/themes';
import { api } from '@/api/client';
import { toast, toastApiError, translateErrorCode } from '@/store/toast';

interface Row {
  id: string;
  number: number;
  name: string;
  comPort: string;
  deviceAddress: number;
  protocol?: 'dart' | null;
  active: boolean;
  connected: boolean;
  fuelTypeId?: string | null;
  tankId?: string | null;
  lastLifetimeCounterL?: string | number | null;
}
interface PortInfo { path: string; label: string; inUse: boolean }
interface FuelOpt { id: string; code: string; name: string }
interface TankOpt { id: string; number: number; name: string; fuelTypeId: string | null }

const same = (a?: string | null, b?: string | null) => (a ?? '').toUpperCase() === (b ?? '').toUpperCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** «Kolonka ulash»: one window from the cable to a working nozzle (DART, RS-485).
 *  It finds the port by itself, keeps asking the line while the operator works on the
 *  wires, shows which of the station's pumps answer right now, and adds a new one with
 *  one press. Everything else (name, number, address) is filled in; the full form stays
 *  behind «Qo'lda qo'shish». */
export default function ConnectPumps({
  columns, fuelTypes, tanks, onClose, onManual,
}: {
  /** The live list — the parent refetches it every 5 s. */
  columns: Row[];
  fuelTypes: FuelOpt[];
  tanks: TankOpt[];
  onClose: () => void;
  onManual: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const { data: ports, isLoading } = useQuery<PortInfo[]>({
    queryKey: ['columns', 'ports'],
    queryFn: () => api.get('/columns/ports').then((r) => r.data),
    refetchInterval: 5_000, // an adapter plugged in meanwhile shows up by itself
  });
  const dart = columns.filter((c) => c.active && c.protocol === 'dart' && c.comPort);
  // A port held by another kind of pump is not offered: it cannot be shared.
  const usable = (ports ?? []).filter(
    (p) => !columns.some((c) => c.active && c.protocol !== 'dart' && same(c.comPort, p.path)),
  );
  const [picked, setPicked] = useState('');
  const auto = usable.find((p) => dart.some((c) => same(c.comPort, p.path))) ?? (usable.length === 1 ? usable[0] : undefined);
  const port = usable.find((p) => same(p.path, picked))?.path ?? auto?.path ?? '';
  const mine = dart.filter((c) => same(c.comPort, port)).sort((a, b) => a.number - b.number);
  const elsewhere = dart.filter((c) => !(ports ?? []).some((p) => same(p.path, c.comPort)));

  const [found, setFound] = useState<number[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scans, setScans] = useState(0);
  const [stopped, setStopped] = useState(false);
  // A double click on «stop» must not land on the button that starts it again.
  const [justStopped, setJustStopped] = useState(false);
  useEffect(() => {
    if (!justStopped) return;
    const h = setTimeout(() => setJustStopped(false), 1000);
    return () => clearTimeout(h);
  }, [justStopped]);
  const [error, setError] = useState('');
  const fresh = found.filter((a) => !mine.some((c) => Number(c.deviceAddress) === a));

  const scan = useCallback(async () => {
    if (!port) return;
    setScanning(true);
    try {
      const r = await api.post('/columns/scan-dart', { comPort: port }).then((x) => x.data);
      if (!alive.current) return;
      setFound((r.found ?? []).map((f: { address: number }) => f.address));
      setError('');
      setScans((n) => n + 1);
    } catch (e: any) {
      if (!alive.current) return;
      const m = e?.response?.data?.message ?? e?.message ?? '';
      setError(translateErrorCode(String(Array.isArray(m) ? m[0] : m)));
    } finally {
      if (alive.current) setScanning(false);
    }
  }, [port]);

  useEffect(() => {
    setFound([]);
    setScans(0);
    setError('');
  }, [port]);

  // Keep looking until a new pump answers; then the line is left to the station and
  // the operator repeats the search by hand.
  const looking = !!port && fresh.length === 0 && !stopped;
  useEffect(() => {
    if (!looking || scanning) return;
    const h = setTimeout(scan, scans === 0 && !error ? 0 : 3000);
    return () => clearTimeout(h);
  }, [looking, scanning, scan, scans, error]);

  // What the new nozzle sells: as the last one set up, else the only product / tank.
  const [choice, setChoice] = useState<Record<number, { fuelTypeId: string; tankId: string }>>({});
  const tanksOf = (fuelTypeId: string) => tanks.filter((x) => String(x.fuelTypeId ?? '') === fuelTypeId);
  const last = [...columns].reverse().find((c) => c.fuelTypeId != null);
  const tankFor = (fuelTypeId: string) => {
    const own = tanksOf(fuelTypeId);
    const prev = [...columns].reverse().find((c) => String(c.fuelTypeId ?? '') === fuelTypeId && c.tankId != null);
    return String((own.find((x) => String(x.id) === String(prev?.tankId)) ?? own[0])?.id ?? '');
  };
  const choiceOf = (a: number) => {
    if (choice[a]) return choice[a];
    const fuelTypeId = String(last?.fuelTypeId ?? fuelTypes[0]?.id ?? '');
    return { fuelTypeId, tankId: tankFor(fuelTypeId) };
  };

  // The first 902 reading is the shift's opening mark; without it the shift has none.
  const saveBaseline = async (id: string) => {
    for (let i = 0; i < 20; i++) {
      await sleep(3000);
      const rows: Row[] = await api.get('/columns').then((r) => r.data).catch(() => []);
      // Already marked (a fill was booked meanwhile): a newer mark would hide a gap.
      if (rows.some((x) => String(x.id) === id && x.lastLifetimeCounterL != null)) return;
      const c = await api.get(`/columns/${id}/counter`).then((r) => r.data).catch(() => null);
      const v = c?.lifetimeLiters;
      if (typeof v !== 'number') continue;
      await api.post('/columns/save-baselines', { items: [{ columnId: id, value: v }] }).catch(() => undefined);
      qc.invalidateQueries({ queryKey: ['columns'] });
      return;
    }
  };

  const [adding, setAdding] = useState<number | null>(null);
  const add = async (address: number) => {
    const { fuelTypeId, tankId } = choiceOf(address);
    // The address is the natural number; when taken, the next after the highest one.
    const number = columns.some((c) => c.number === address) ? Math.max(...columns.map((c) => c.number)) + 1 : address;
    setAdding(address);
    try {
      const c = await api
        .post('/columns', {
          number,
          name: t('connect.pumpName', { n: number }),
          comPort: port,
          protocol: 'dart',
          deviceAddress: address,
          active: true,
          fuelTypeId: fuelTypeId || null,
          tankId: tankId || null,
        })
        .then((r) => r.data);
      toast.success(t('connect.added', { n: number }));
      await qc.invalidateQueries({ queryKey: ['columns'] });
      void saveBaseline(String(c.id));
    } catch (e: any) {
      toastApiError(e, t('common.error'));
    } finally {
      if (alive.current) setAdding(null);
    }
  };

  const online = mine.filter((c) => c.connected).length;
  // Not one byte from anybody after a full search: the fault is common to all pumps.
  const silent = !!port && scans > 0 && fresh.length === 0 && online === 0 && !error;
  let next = 1;
  while (next < 32 && (mine.some((c) => Number(c.deviceAddress) === next) || fresh.includes(next))) next++;

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Content maxWidth="560px">
        <Dialog.Title mb="1">{t('connect.title')}</Dialog.Title>
        <Text as="p" size="2" color="gray" mb="3">{t('connect.intro')}</Text>

        {ports && usable.length === 0 && (
          <Callout.Root color="red" mb="3">
            <Callout.Text>
              {elsewhere.length > 0 ? t('connect.portGone', { port: elsewhere[0].comPort }) : t('connect.noPort')}
            </Callout.Text>
          </Callout.Root>
        )}
        {usable.length > 1 && (
          <Flex align="center" justify="between" gap="3" mb="3">
            <Text size="2">{t('connect.port')}</Text>
            <Select.Root value={port || undefined} onValueChange={setPicked}>
              <Select.Trigger placeholder={t('connect.pickPort')} style={{ width: 260 }} />
              <Select.Content>
                {usable.map((p) => <Select.Item key={p.path} value={p.path}>{p.label}</Select.Item>)}
              </Select.Content>
            </Select.Root>
          </Flex>
        )}

        {mine.length > 0 && (
          <Box mb="3">
            {mine.map((c) => (
              <Flex key={c.id} align="center" justify="between" py="2" style={{ borderBottom: '1px solid var(--gray-4)' }}>
                <Text size="2">
                  <strong>№{c.number}</strong> {c.name}{' '}
                  <Text color="gray">· {t('connect.address', { a: c.deviceAddress })}</Text>
                </Text>
                <Badge color={c.connected ? 'green' : 'red'}>{t(c.connected ? 'connect.online' : 'connect.offline')}</Badge>
              </Flex>
            ))}
          </Box>
        )}

        {fresh.map((a) => {
          const ch = choiceOf(a);
          return (
            <Box key={a} data-found={a} p="3" mb="3" style={{ border: '1px solid var(--green-7)', background: 'var(--green-2)', borderRadius: 10 }}>
              <Text as="div" size="2" weight="bold" mb="2">{t('connect.found', { a })}</Text>
              <Flex gap="2" align="center" wrap="wrap">
                <Select.Root
                  value={ch.fuelTypeId || undefined}
                  onValueChange={(v) => setChoice({ ...choice, [a]: { fuelTypeId: v, tankId: tankFor(v) } })}
                >
                  <Select.Trigger placeholder={t('fuel.fuelType')} style={{ flex: 1 }} />
                  <Select.Content>
                    {fuelTypes.map((f) => <Select.Item key={f.id} value={String(f.id)}>{f.code}</Select.Item>)}
                  </Select.Content>
                </Select.Root>
                <Select.Root
                  value={ch.tankId || undefined}
                  disabled={!ch.fuelTypeId}
                  onValueChange={(v) => setChoice({ ...choice, [a]: { ...ch, tankId: v } })}
                >
                  <Select.Trigger placeholder={t('fuel.tank')} style={{ flex: 1 }} />
                  <Select.Content>
                    {tanksOf(ch.fuelTypeId).map((x) => (
                      <Select.Item key={x.id} value={String(x.id)}>№{x.number} — {x.name}</Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
                <Button color="green" disabled={adding !== null || !ch.fuelTypeId || !ch.tankId} onClick={() => add(a)}>
                  {adding === a ? '…' : t('common.add')}
                </Button>
              </Flex>
              {(!ch.fuelTypeId || !ch.tankId) && (
                <Text as="div" size="1" color="red" mt="1">{t('connect.needFuel')}</Text>
              )}
            </Box>
          );
        })}

        {silent && (
          <Callout.Root color="red" mb="3" data-silent>
            <Callout.Text>
              <strong>{t('connect.silentTitle', { port })}</strong>
              <br />1. {t('connect.silent1')}
              <br />2. {t('connect.silent2')}
              <br />3. {t('connect.silent3')}
            </Callout.Text>
          </Callout.Root>
        )}
        {!silent && online > 0 && online < mine.length && (
          <Callout.Root color="amber" mb="3"><Callout.Text>{t('connect.someSilent')}</Callout.Text></Callout.Root>
        )}
        {error && <Callout.Root color="amber" mb="3"><Callout.Text>{error}</Callout.Text></Callout.Root>}

        {port && (
          <Flex align="center" gap="2" mb="3" style={{ minHeight: 32 }}>
            {!stopped && (looking || scanning) ? (
              <>
                <Spinner />
                <Text size="2" color="gray" style={{ flex: 1 }}>{t('connect.looking', { port })}</Text>
                {/* A round already sent to the line ends by itself; no new one starts. */}
                <Button variant="soft" color="red" onClick={() => { setStopped(true); setJustStopped(true); }}>{t('connect.stop')}</Button>
              </>
            ) : (
              <>
                <Button variant="soft" disabled={justStopped} onClick={() => { setStopped(false); if (!scanning) void scan(); }}>{t('connect.again')}</Button>
                {stopped && <Text size="2" color="gray">{t('connect.stopped')}</Text>}
              </>
            )}
          </Flex>
        )}

        <details>
          <summary style={{ cursor: 'pointer', fontSize: 14 }}>{t('connect.keypad', { code: `65${String(next).padStart(2, '0')}` })}</summary>
          <Text as="div" size="2" color="gray" mt="2" style={{ whiteSpace: 'pre-line' }}>
            {t('connect.keypadSteps', { code: `65${String(next).padStart(2, '0')}` })}
          </Text>
        </details>

        <Flex justify="between" mt="4">
          <Button variant="ghost" color="gray" onClick={onManual} disabled={isLoading}>{t('connect.manual')}</Button>
          <Button variant="soft" color="gray" onClick={onClose}>{t('common.close')}</Button>
        </Flex>
      </Dialog.Content>
    </Dialog.Root>
  );
}
