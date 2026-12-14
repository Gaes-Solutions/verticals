import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-store";
import { fecha, money } from "@/lib/format";
import { getEcommerceConfig } from "@/services/negocio";
import { colors, space } from "@/theme";
import { Badge, Button, Card, EmptyState, Icon, Input, Loading } from "@/ui";
import Constants from "expo-constants";
import { useCallback, useEffect, useState } from "react";
import { Alert, Share, StyleSheet, Text, View } from "react-native";

type Cobro = {
  id: string;
  token: string;
  concepto: string;
  monto: string;
  clienteNombre: string | null;
  clienteTelefono: string | null;
  status: string;
  createdAt: string;
};
type ListaCobros = { items: Cobro[]; totalCobrado: number; pendiente: number };

function linkPublico(
  token: string,
  domain?: string | null,
  subdomain?: string | null,
): string | null {
  const host = domain?.trim() || (subdomain ? `${subdomain}.shop.angaes.com` : null);
  if (!host || /[\s/@]/.test(host)) return null;
  try {
    if (new URL(`https://${host}`).host.toLowerCase() !== host.toLowerCase()) return null;
  } catch {
    return null;
  }
  return `https://${host}/cobro/${encodeURIComponent(token)}`;
}

function montoValido(concepto: string, monto: number): boolean {
  return Boolean(concepto.trim()) && Number.isFinite(monto) && monto >= 1;
}

async function compartirCobro(cobro: Cobro, staging: boolean): Promise<void> {
  if (staging) {
    Alert.alert(
      "Cobro de pruebas creado",
      "El cobro quedó en staging. No comparto un link que pueda abrir la tienda de producción.",
    );
    return;
  }
  try {
    const config = await getEcommerceConfig();
    const url = linkPublico(cobro.token, config.dominioPropio, config.subdominio);
    if (url) {
      await Share.share({
        message: `Link para pagar ${money(cobro.monto)} (${cobro.concepto}): ${url}`,
      });
    } else {
      Alert.alert(
        "Cobro creado",
        "Configura el dominio o subdominio de tu tienda para generar el link público.",
      );
    }
  } catch (e) {
    Alert.alert(
      "Cobro creado; falta preparar el link",
      e instanceof Error
        ? e.message
        : "Revisa el dominio de tu tienda e intenta compartirlo otra vez.",
    );
  }
}

export default function Cobros() {
  const user = useAuth((state) => state.user);
  const canCreate = user?.isOwner === true || (user?.permissions ?? []).includes("ventas.crear");
  const stageWarning = Constants.expoConfig?.extra?.appVariant === "staging";
  const [data, setData] = useState<ListaCobros>({ items: [], totalCobrado: 0, pendiente: 0 });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [concepto, setConcepto] = useState("");
  const [monto, setMonto] = useState("");
  const [clienteNombre, setClienteNombre] = useState("");
  const [clienteTelefono, setClienteTelefono] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.get<ListaCobros>("/t/cobros");
      setData(list);
    } catch (e) {
      Alert.alert("No se pudieron cargar los cobros", e instanceof Error ? e.message : "Error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const create = async () => {
    const amount = Number(monto);
    if (!montoValido(concepto, amount)) {
      Alert.alert("Revisa los datos", "Escribe un concepto y un monto válido, de al menos $1.");
      return;
    }
    setBusy(true);
    let created: Cobro;
    try {
      created = await api.post<Cobro>("/t/cobros", {
        concepto: concepto.trim(),
        monto: amount.toFixed(2),
        ...(clienteNombre.trim() ? { clienteNombre: clienteNombre.trim() } : {}),
        ...(clienteTelefono.trim() ? { clienteTelefono: clienteTelefono.trim() } : {}),
      });
    } catch (e) {
      Alert.alert("No se pudo crear el cobro", e instanceof Error ? e.message : "Error");
      setBusy(false);
      return;
    }

    setConcepto("");
    setMonto("");
    setClienteNombre("");
    setClienteTelefono("");
    setShowForm(false);
    await refresh();
    await compartirCobro(created, stageWarning);
    setBusy(false);
  };

  const cancel = (item: Cobro) =>
    Alert.alert("Cancelar cobro", `El link de “${item.concepto}” dejará de funcionar.`, [
      { text: "Volver", style: "cancel" },
      {
        text: "Cancelar cobro",
        style: "destructive",
        onPress: () => {
          setBusy(true);
          void api
            .post(`/t/cobros/${item.id}/cancelar`, {})
            .then(refresh)
            .catch((e) =>
              Alert.alert("No se pudo cancelar", e instanceof Error ? e.message : "Error"),
            )
            .finally(() => setBusy(false));
        },
      },
    ]);

  if (loading) return <Loading />;
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={s.toolbar}>
        <View style={{ flex: 1 }}>
          <Text style={s.heading}>Cobros / Links de pago</Text>
          <Text style={s.subtitle}>Genera un link para cobrar a distancia.</Text>
        </View>
        {canCreate ? (
          <Button label="Nuevo" icon="add" onPress={() => setShowForm((v) => !v)} />
        ) : null}
      </View>
      {stageWarning ? (
        <Text style={s.notice}>
          Ambiente de pruebas: los cobros se crean en staging y no afectan producción.
        </Text>
      ) : null}
      {showForm ? (
        <Card style={s.form}>
          <Text style={s.section}>Nuevo cobro</Text>
          <Input
            label="Concepto"
            value={concepto}
            onChangeText={setConcepto}
            placeholder="Anticipo de pedido"
            maxLength={120}
          />
          <Input
            label="Monto (MXN)"
            value={monto}
            onChangeText={setMonto}
            keyboardType="decimal-pad"
            placeholder="250.00"
          />
          <Input
            label="Cliente (opcional)"
            value={clienteNombre}
            onChangeText={setClienteNombre}
            maxLength={120}
          />
          <Input
            label="Teléfono (opcional)"
            value={clienteTelefono}
            onChangeText={setClienteTelefono}
            keyboardType="phone-pad"
            maxLength={30}
          />
          <Button
            label="Crear y compartir"
            icon="link"
            busy={busy}
            disabled={busy}
            onPress={() => void create()}
          />
        </Card>
      ) : null}
      <View style={s.totals}>
        <Card style={s.stat}>
          <Text style={s.statLabel}>Cobrado</Text>
          <Text style={s.statValue}>{money(data.totalCobrado)}</Text>
        </Card>
        <Card style={s.stat}>
          <Text style={s.statLabel}>Pendiente</Text>
          <Text style={s.statValue}>{money(data.pendiente)}</Text>
        </Card>
      </View>
      <View style={s.listHead}>
        <Text style={s.section}>Links recientes</Text>
        <Icon name="refresh" color={colors.brand} onPress={() => void refresh()} />
      </View>
      {!data.items.length ? (
        <EmptyState icon="link-outline" title="Aún no hay cobros" />
      ) : (
        data.items.map((item) => (
          <Card key={item.id} style={s.item}>
            <View style={s.itemTop}>
              <Text style={s.itemTitle} numberOfLines={2}>
                {item.concepto}
              </Text>
              <Text style={s.amount}>{money(item.monto)}</Text>
            </View>
            <View style={s.itemTop}>
              <Text style={s.meta}>
                {item.clienteNombre ?? "Sin cliente"} · {fecha(item.createdAt)}
              </Text>
              <Badge
                label={item.status}
                tone={
                  item.status === "pagado"
                    ? "ok"
                    : item.status === "pendiente"
                      ? "neutral"
                      : "danger"
                }
              />
            </View>
            {item.status === "pendiente" && canCreate ? (
              <View style={s.actions}>
                <Button
                  label="Cancelar link"
                  icon="close"
                  variant="outline"
                  disabled={busy}
                  onPress={() => cancel(item)}
                />
              </View>
            ) : null}
          </Card>
        ))
      )}
    </View>
  );
}

const s = StyleSheet.create({
  toolbar: { padding: space.lg, flexDirection: "row", alignItems: "center", gap: space.sm },
  heading: { color: colors.ink, fontWeight: "800", fontSize: 19 },
  subtitle: { color: colors.muted, marginTop: 4, fontSize: 13 },
  notice: {
    color: colors.info,
    paddingHorizontal: space.lg,
    paddingBottom: space.sm,
    fontSize: 13,
  },
  form: { marginHorizontal: space.lg, marginBottom: space.md, gap: space.md },
  section: { color: colors.ink, fontSize: 16, fontWeight: "800" },
  totals: { flexDirection: "row", paddingHorizontal: space.lg, gap: space.sm },
  stat: { flex: 1 },
  statLabel: { color: colors.muted, fontSize: 12 },
  statValue: { color: colors.brand, fontSize: 19, fontWeight: "800", marginTop: space.xs },
  listHead: {
    marginHorizontal: space.lg,
    marginTop: space.lg,
    marginBottom: space.sm,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  item: { marginHorizontal: space.lg, marginBottom: space.sm, gap: space.sm },
  itemTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  itemTitle: { color: colors.ink, fontSize: 14, fontWeight: "700", flex: 1 },
  amount: { color: colors.ink, fontSize: 15, fontWeight: "800" },
  meta: { color: colors.muted, fontSize: 12, flex: 1 },
  actions: {
    borderTopWidth: 1,
    borderTopColor: colors.line,
    paddingTop: space.sm,
    alignItems: "flex-start",
  },
});
