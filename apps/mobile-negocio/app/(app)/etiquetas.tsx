import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-store";
import { money } from "@/lib/format";
import { type LabelItem, labelsHtml } from "@/services/labels";
import { colors, space } from "@/theme";
import { Button, Card, EmptyState, Icon, Input, Loading } from "@/ui";
import * as Print from "expo-print";
import { useState } from "react";
import { Alert, ScrollView, StyleSheet, Switch, Text, View } from "react-native";

type Producto = {
  id: string;
  nombre: string;
  variantes: Array<{ sku: string; precioBase: string }>;
};
type ProductPage = { items: Producto[]; total: number };
type LabelSize = "chica" | "mediana";

function variante(p: Producto) {
  return p.variantes[0];
}

export default function Etiquetas() {
  const user = useAuth((state) => state.user);
  const puedeLeer = user?.isOwner === true || (user?.permissions ?? []).includes("productos.leer");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Producto[]>([]);
  const [searching, setSearching] = useState(false);
  const [items, setItems] = useState<LabelItem[]>([]);
  const [size, setSize] = useState<LabelSize>("chica");
  const [includePrice, setIncludePrice] = useState(true);
  const [includeQr, setIncludeQr] = useState(false);
  const [printing, setPrinting] = useState(false);

  const search = async () => {
    setSearching(true);
    try {
      const q = query.trim() ? `&q=${encodeURIComponent(query.trim())}` : "";
      const page = await api.get<ProductPage>(`/t/productos?pageSize=30${q}`);
      setResults(page.items);
    } catch (e) {
      Alert.alert(
        "No se encontraron productos",
        e instanceof Error ? e.message : "Intenta de nuevo.",
      );
    } finally {
      setSearching(false);
    }
  };

  const add = (product: Producto) => {
    const v = variante(product);
    if (!v) {
      Alert.alert("Sin variante", "Este producto no tiene una variante que se pueda etiquetar.");
      return;
    }
    setItems((prev) => {
      const existing = prev.find((item) => item.id === product.id);
      if (existing)
        return prev.map((item) =>
          item.id === product.id ? { ...item, cantidad: item.cantidad + 1 } : item,
        );
      return [
        ...prev,
        {
          id: product.id,
          nombre: product.nombre,
          sku: v.sku,
          precio: v.precioBase,
          cantidad: 1,
        },
      ];
    });
  };

  const quantity = (id: string, change: number) =>
    setItems((prev) =>
      prev.map((item) =>
        item.id === id
          ? { ...item, cantidad: Math.min(500, Math.max(1, item.cantidad + change)) }
          : item,
      ),
    );

  const print = async () => {
    if (!items.length) return;
    const count = items.reduce((total, item) => total + item.cantidad, 0);
    if (count > 500) {
      Alert.alert("Demasiadas etiquetas", "Imprime un máximo de 500 etiquetas por lote.");
      return;
    }
    setPrinting(true);
    try {
      await Print.printAsync({ html: labelsHtml(items, { size, includePrice, includeQr }) });
    } catch (e) {
      Alert.alert(
        "No se pudo abrir la impresión",
        e instanceof Error ? e.message : "Intenta de nuevo.",
      );
    } finally {
      setPrinting(false);
    }
  };

  if (!puedeLeer)
    return <EmptyState icon="lock-closed-outline" title="No tienes acceso a productos" />;
  const total = items.reduce((sum, item) => sum + item.cantidad, 0);

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={s.root}>
      <Card>
        <Text style={s.title}>Etiquetas y códigos</Text>
        <Text style={s.description}>
          Busca productos y prepara etiquetas para imprimir o guardar como PDF.
        </Text>
        <View style={s.search}>
          <View style={{ flex: 1 }}>
            <Input
              label="Producto o SKU"
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={() => void search()}
              placeholder="Buscar producto…"
              returnKeyType="search"
            />
          </View>
          <Button
            label="Buscar"
            icon="search"
            busy={searching}
            disabled={searching}
            onPress={() => void search()}
          />
        </View>
        {searching ? (
          <Loading />
        ) : results.length ? (
          results.map((product) => (
            <View key={product.id} style={s.product}>
              <View style={{ flex: 1 }}>
                <Text style={s.productName}>{product.nombre}</Text>
                <Text style={s.meta}>
                  {variante(product)?.sku ?? "Sin SKU"} ·{" "}
                  {variante(product) ? money(variante(product)?.precioBase ?? "0") : ""}
                </Text>
              </View>
              <Icon name="add-circle" color={colors.brand} size={28} onPress={() => add(product)} />
            </View>
          ))
        ) : (
          <Text style={s.meta}>Busca por nombre, SKU o código de barras.</Text>
        )}
      </Card>

      <Card style={{ marginTop: space.md }}>
        <View style={s.between}>
          <Text style={s.title}>A imprimir ({total})</Text>
          <Button
            label="Imprimir"
            icon="print"
            busy={printing}
            disabled={!total || printing}
            onPress={() => void print()}
          />
        </View>
        {!items.length ? (
          <EmptyState icon="pricetag-outline" title="Agrega productos" />
        ) : (
          items.map((item) => (
            <View key={item.id} style={s.product}>
              <View style={{ flex: 1 }}>
                <Text style={s.productName}>{item.nombre}</Text>
                <Text style={s.meta}>
                  {item.sku} · {money(item.precio)}
                </Text>
              </View>
              <Icon
                name="remove-circle-outline"
                color={colors.muted}
                size={26}
                onPress={() => quantity(item.id, -1)}
              />
              <Text style={s.quantity}>{item.cantidad}</Text>
              <Icon
                name="add-circle-outline"
                color={colors.brand}
                size={26}
                onPress={() => quantity(item.id, 1)}
              />
              <Icon
                name="trash-outline"
                color={colors.danger}
                size={22}
                onPress={() => setItems((prev) => prev.filter((p) => p.id !== item.id))}
              />
            </View>
          ))
        )}
        <Text style={s.label}>Tamaño</Text>
        <View style={s.sizes}>
          <Button
            label={`Chica · 40 mm${size === "chica" ? " ✓" : ""}`}
            variant={size === "chica" ? "primary" : "outline"}
            onPress={() => setSize("chica")}
          />
          <Button
            label={`Mediana · 55 mm${size === "mediana" ? " ✓" : ""}`}
            variant={size === "mediana" ? "primary" : "outline"}
            onPress={() => setSize("mediana")}
          />
        </View>
        <Option label="Incluir precio" value={includePrice} onChange={setIncludePrice} />
        <Option label="Incluir QR del SKU" value={includeQr} onChange={setIncludeQr} />
      </Card>
      <View style={{ height: space.xl }} />
    </ScrollView>
  );
}

function Option({
  label,
  value,
  onChange,
}: { label: string; value: boolean; onChange: (value: boolean) => void }) {
  return (
    <View style={s.option}>
      <Text style={s.productName}>{label}</Text>
      <Switch value={value} onValueChange={onChange} trackColor={{ true: colors.brand }} />
    </View>
  );
}

const s = StyleSheet.create({
  root: { padding: space.lg },
  title: { color: colors.ink, fontWeight: "800", fontSize: 17 },
  description: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 19,
    marginTop: space.xs,
    marginBottom: space.md,
  },
  search: { flexDirection: "row", alignItems: "flex-end", gap: space.sm, marginBottom: space.sm },
  product: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingVertical: space.sm,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
  productName: { color: colors.ink, fontWeight: "600", fontSize: 13, flexShrink: 1 },
  meta: { color: colors.muted, fontSize: 12, marginTop: 3 },
  between: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    marginBottom: space.sm,
  },
  quantity: { color: colors.ink, fontWeight: "700", minWidth: 20, textAlign: "center" },
  label: {
    color: colors.text,
    fontSize: 13,
    fontWeight: "700",
    marginTop: space.md,
    marginBottom: space.xs,
  },
  sizes: { gap: space.sm },
  option: {
    minHeight: 50,
    borderTopWidth: 1,
    borderTopColor: colors.line,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: space.sm,
  },
});
