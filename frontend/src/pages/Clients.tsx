import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import {
  Badge,
  Box,
  Button,
  Card,
  Dialog,
  Flex,
  Grid,
  Heading,
  Text,
  TextField,
} from "@radix-ui/themes";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Tooltip,
} from "recharts";
import { useNavigate } from "react-router-dom";
import { api } from "@/api/client";
import { useAuthStore } from "@/store/auth";
import { useApiMutation } from "@/hooks/useApiMutation";
import { toast } from "@/store/toast";
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from "@/components/Pagination";
import StatCard from "@/components/StatCard";
import { MoneyIcon, WalletIcon, AlertIcon, UsersIcon, UserIcon, PlusIcon, PencilIcon } from "@/components/statIcons";
import { useChartTheme, CHART_BRAND, compactNumber } from "@/styles/chartTheme";
import { useUrlState } from "@/hooks/useUrlState";

// Paid (green) vs Debt (red) — a fixed two-slice semantic palette.
const PAID_DEBT_COLORS = [CHART_BRAND.green, CHART_BRAND.red];

interface CClient {
  id: string;
  name: string;
  inn?: string;
  phone?: string;
  contactPerson?: string;
  address?: string;
  totalCharged: number;
  totalPaid: number;
  balanceDebt: number;
  active: boolean;
}

interface ClientsStats {
  totals: { charged: number; paid: number; debt: number; count: number };
  topDebtors: { id: string; name: string; balanceDebt: number }[];
}

export default function Clients() {
  const { t } = useTranslation();
  const nav = useNavigate();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const { sp, update } = useUrlState();
  const ct = useChartTheme();

  const q = sp.get("q") || "";
  const page = Math.max(1, Number(sp.get("page") || "1"));
  const limit = (() => {
    const n = Number(sp.get("limit"));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const [dlg, setDlg] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<any>({
    name: "",
    inn: "",
    phone: "",
    contactPerson: "",
    address: "",
    active: true,
  });

  const { data: stats } = useQuery<ClientsStats>({
    queryKey: ["clients-stats"],
    queryFn: () => api.get("/clients/statistics").then((r) => r.data),
  });
  const { data, isLoading } = useQuery<{ items: CClient[]; total: number }>({
    queryKey: ["clients", q, page, limit],
    queryFn: () =>
      api
        .get("/clients", { params: { q: q || undefined, page, limit } })
        .then((r) => r.data),
  });

  const createMut = useApiMutation<any, CClient>({
    mutationFn: (payload) => api.post("/clients", payload).then((r) => r.data),
    successTitle: t("common.created"),
    invalidate: [["clients"], ["clients-stats"]],
    onSuccess: () => setDlg(false),
  });
  const updateMut = useApiMutation<{ id: string; payload: any }, CClient>({
    mutationFn: ({ id, payload }) =>
      api.patch(`/clients/${id}`, payload).then((r) => r.data),
    successTitle: t("common.updated"),
    invalidate: [["clients"], ["clients-stats"]],
    onSuccess: () => setDlg(false),
  });

  const open = (c?: CClient) => {
    setEditId(c?.id ?? null);
    // Copy ONLY the editable fields. Spreading the whole row (`{ ...c }`) put
    // id/createdAt/syncId/version and the derived balances into the form, and
    // save() posts the form verbatim — so PATCH was rejected wholesale by the
    // global ValidationPipe (`forbidNonWhitelisted`), making it impossible to
    // edit a client at all. Balances are recomputed server-side and must never
    // be client-writable anyway.
    setForm(
      c
        ? {
            name: c.name ?? "",
            inn: c.inn ?? "",
            phone: c.phone ?? "",
            contactPerson: c.contactPerson ?? "",
            address: c.address ?? "",
            active: c.active,
          }
        : {
            name: "",
            inn: "",
            phone: "",
            contactPerson: "",
            address: "",
            active: true,
          },
    );
    setDlg(true);
  };
  const save = () => {
    if (!form.name || form.name.length < 2) {
      toast.error(t("common.error"), t("common.enterName"));
      return;
    }
    if (editId) updateMut.mutate({ id: editId, payload: form });
    else createMut.mutate(form);
  };

  const pieData = stats
    ? [
        { name: "Paid", value: stats.totals.paid },
        { name: "Debt", value: stats.totals.debt },
      ]
    : [];

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Heading size="6">{t("menu.clients")}</Heading>
        {hasPerm("clients.write") && (
          <Button onClick={() => open()}><PlusIcon /> {t("common.create")}</Button>
        )}
      </Flex>

      <div className="azs-kpi-row" style={{ marginBottom: 12 }}>
        <StatCard
          label={t("common.count")}
          value={Number(stats?.totals.count ?? 0)}
          accent="#6366f1"
          icon={<UsersIcon />}
        />
        <StatCard
          label={t("common.amount")}
          value={Number(stats?.totals.charged ?? 0)}
          accent="#3b82f6"
          icon={<WalletIcon />}
        />
        <StatCard
          label={t("common.paid")}
          value={Number(stats?.totals.paid ?? 0)}
          accent="#10b981"
          valueColor="var(--green-11)"
          icon={<MoneyIcon />}
        />
        <StatCard
          label={t("common.debt")}
          value={Number(stats?.totals.debt ?? 0)}
          accent="#f43f5e"
          valueColor="var(--red-11)"
          icon={<AlertIcon />}
        />
      </div>

      <Grid columns="2" gap="3" mb="3">
        <Card>
          <Heading size="3" mb="2">
            {t("common.paid_vs_debt")}
          </Heading>
          <ResponsiveContainer width="100%" height={220}>
            <PieChart>
              <Pie
                data={pieData}
                dataKey="value"
                nameKey="name"
                outerRadius={82}
                innerRadius={46}
                paddingAngle={2}
                stroke={ct.surface}
                strokeWidth={2}
                label={(e: any) => compactNumber(e.value)}
              >
                {pieData.map((_, i) => (
                  <Cell key={i} fill={PAID_DEBT_COLORS[i % PAID_DEBT_COLORS.length]} />
                ))}
              </Pie>
              <Tooltip
                formatter={(value: any, name: string) => [
                  Number(value).toLocaleString(),
                  name === "Paid" ? t("common.paid") : t("common.debt"),
                ]}
                contentStyle={{
                  background: ct.tooltip.background,
                  border: ct.tooltip.border,
                  borderRadius: ct.tooltip.borderRadius,
                  color: ct.tooltip.color,
                  boxShadow: ct.tooltip.boxShadow,
                  fontSize: 12,
                }}
                itemStyle={{ color: ct.tooltip.color }}
              />
            </PieChart>
          </ResponsiveContainer>
        </Card>
        <Card>
          <Heading size="3" mb="2">
            {t("common.top_debtors")}
          </Heading>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart
              data={stats?.topDebtors ?? []}
              margin={{ top: 6, left: 0, right: 10, bottom: 0 }}
            >
              <defs>
                <linearGradient id="gDebt" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={CHART_BRAND.red} stopOpacity={0.95} />
                  <stop offset="100%" stopColor={CHART_BRAND.red} stopOpacity={0.5} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="4 4" stroke={ct.grid} vertical={false} />
              <XAxis
                dataKey="name"
                tick={{ fontSize: 11, fill: ct.tick }}
                axisLine={{ stroke: ct.axis }}
                tickLine={{ stroke: ct.axis }}
                interval={0}
              />
              <YAxis
                tick={{ fontSize: 11, fill: ct.tick }}
                axisLine={{ stroke: ct.axis }}
                tickLine={{ stroke: ct.axis }}
                width={48}
                tickFormatter={compactNumber}
              />
              <Tooltip
                formatter={(v: any) => [Number(v).toLocaleString(), t("common.debt")]}
                cursor={{ fill: ct.grid }}
                contentStyle={{
                  background: ct.tooltip.background,
                  border: ct.tooltip.border,
                  borderRadius: ct.tooltip.borderRadius,
                  color: ct.tooltip.color,
                  boxShadow: ct.tooltip.boxShadow,
                  fontSize: 12,
                }}
                itemStyle={{ color: ct.tooltip.color }}
                labelStyle={{ color: ct.tooltip.color, fontWeight: 600 }}
              />
              <Bar dataKey="balanceDebt" fill="url(#gDebt)" radius={[6, 6, 0, 0]} maxBarSize={46} name={t("common.debt")} />
            </BarChart>
          </ResponsiveContainer>
        </Card>
      </Grid>

      <Card mb="3">
        <Box style={{ maxWidth: 320 }}>
          <Text size="2" mb="1" as="div">
            {t("common.search")}
          </Text>
          <TextField.Root
            value={q}
            placeholder={t("common.search_client")}
            onChange={(e) =>
              update({ q: e.target.value || undefined, page: undefined })
            }
          />
        </Box>
      </Card>

      <Card>
        {isLoading ? (
          <Text color="gray">{t("common.loading")}</Text>
        ) : (
          <table className="azs-table">
            <thead>
              <tr>
                <th>{t("common.name")}</th>
                <th>{t("common.inn")}</th>
                <th>{t("common.phone")}</th>
                <th>{t("common.charged")}</th>
                <th>{t("common.paid")}</th>
                <th>{t("common.debt")}</th>
                <th>{t("common.status")}</th>
                <th style={{ textAlign: "right" }}>{t("common.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {(data?.items ?? []).map((c) => (
                <tr
                  key={c.id}
                  className="cursor-pointer"
                  onClick={() => nav(`/clients/${c.id}`)}
                >
                  <td>
                    <Text weight="medium">{c.name}</Text>
                  </td>
                  <td>{c.inn ?? "—"}</td>
                  <td>{c.phone ?? "—"}</td>
                  <td className="text-right text-mono">
                    {Number(c.totalCharged).toLocaleString()}
                  </td>
                  <td
                    className="text-right text-mono"
                    style={{ color: "var(--green-11)" }}
                  >
                    {Number(c.totalPaid).toLocaleString()}
                  </td>
                  <td
                    className="text-right text-mono"
                    style={{ color: "var(--red-11)" }}
                  >
                    {Number(c.balanceDebt).toLocaleString()}
                  </td>
                  <td>
                    <Badge color={c.active ? "green" : "gray"}>
                      {c.active ? t("common.active") : t("common.inactive")}
                    </Badge>
                  </td>
                  <td
                    style={{ textAlign: "right" }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Flex gap="2" justify="end">
                      <Button
                        size="1"
                        variant="soft"
                        onClick={() => nav(`/clients/${c.id}`)}
                      >
                        {t("common.details")}
                      </Button>
                      {hasPerm("clients.write") && (
                        <Button size="1" variant="soft" onClick={() => open(c)}>
                          <PencilIcon size={14} />
                        </Button>
                      )}
                    </Flex>
                  </td>
                </tr>
              ))}
              {(data?.items.length ?? 0) === 0 && (
                <tr>
                  <td
                    colSpan={8}
                    style={{ textAlign: "center", color: "var(--gray-11)" }}
                  >
                    {t("common.empty")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </Card>

      <Pagination
        page={page}
        limit={limit}
        total={data?.total ?? 0}
        onPageChange={(n) => update({ page: n <= 1 ? undefined : String(n) })}
        onLimitChange={(n) =>
          update({ limit: n === DEFAULT_LIMIT ? undefined : String(n), page: undefined })
        }
      />

      <Dialog.Root open={dlg} onOpenChange={setDlg}>
        <Dialog.Content maxWidth="480px">
          <Dialog.Title style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
            {editId ? t("common.edit") : t("common.create")}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-violet">
              {editId ? (form.name?.trim()?.[0]?.toUpperCase() || <UserIcon size={22} />) : <UserIcon size={22} />}
            </div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">
                {editId ? t("common.edit") : t("common.create")}
              </Text>
              <Text as="div" size="1" color="gray" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {editId ? (form.name || "—") : t("menu.clients")}
              </Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <div className="azs-form-field">
              <label className="azs-form-label">{t("common.name")}</label>
              <TextField.Root
                size="3"
                value={form.name ?? ""}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                autoFocus
              />
            </div>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t("common.inn")}</label>
                <TextField.Root
                  size="3"
                  value={form.inn ?? ""}
                  onChange={(e) => setForm({ ...form, inn: e.target.value })}
                />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t("common.phone")}</label>
                <TextField.Root
                  size="3"
                  value={form.phone ?? ""}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                />
              </div>
            </Grid>
            <div className="azs-form-field">
              <label className="azs-form-label">{t("common.contactPerson")}</label>
              <TextField.Root
                size="3"
                value={form.contactPerson ?? ""}
                onChange={(e) => setForm({ ...form, contactPerson: e.target.value })}
              />
            </div>
            <div className="azs-form-field">
              <label className="azs-form-label">{t("common.address")}</label>
              <TextField.Root
                size="3"
                value={form.address ?? ""}
                onChange={(e) => setForm({ ...form, address: e.target.value })}
              />
            </div>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close>
              <Button variant="soft" color="gray" size="2">
                {t("common.cancel")}
              </Button>
            </Dialog.Close>
            <Button
              onClick={save}
              size="2"
              disabled={createMut.isPending || updateMut.isPending}
            >
              {createMut.isPending || updateMut.isPending ? "…" : t("common.save")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </Box>
  );
}
