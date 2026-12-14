import { API_URL, TOKEN_KEY } from "@/config";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-store";
import { secureStorage } from "@/lib/storage";
import { colors, space } from "@/theme";
import { Button, Card, Icon, Loading } from "@/ui";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system";
import { useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";

type Resultado = { archivo: string; codigo: string; estado: "subida" | "error"; detalle?: string };
type ProductoEncontrado = { id: string };
type UploadResponse = { status: number; body: string };

function codigoArchivo(nombre: string): string {
  return nombre
    .replace(/\.[^.]+$/, "")
    .replace(/[\s_]+/g, " ")
    .trim();
}

async function subir(asset: DocumentPicker.DocumentPickerAsset, token: string): Promise<void> {
  const mime = asset.mimeType?.toLowerCase();
  if (!mime || !["image/jpeg", "image/png", "image/webp"].includes(mime))
    throw new Error("Formato no admitido. Usa JPG, PNG o WebP.");
  if (asset.size && asset.size > 5 * 1024 * 1024)
    throw new Error("La foto pesa más de 5 MB. Reduce su tamaño e inténtalo otra vez.");

  const codigo = codigoArchivo(asset.name);
  if (!codigo) throw new Error("El archivo debe llamarse como el SKU o código de barras.");
  const producto = await api.get<ProductoEncontrado>(
    `/t/productos/buscar/${encodeURIComponent(codigo)}`,
  );
  const response = (await FileSystem.uploadAsync(
    `${API_URL}/t/productos/${encodeURIComponent(producto.id)}/imagenes`,
    asset.uri,
    {
      httpMethod: "POST",
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": mime },
      sessionType: FileSystem.FileSystemSessionType.BACKGROUND,
    },
  )) as UploadResponse;
  if (response.status < 200 || response.status >= 300) {
    let message = "No se pudo guardar la foto.";
    try {
      message = (JSON.parse(response.body) as { message?: string }).message ?? message;
    } catch {
      // Keep the safe generic message for a non-JSON response.
    }
    throw new Error(message);
  }
}

export default function FotosProductos() {
  const user = useAuth((state) => state.user);
  const puedeEditar =
    user?.isOwner === true || (user?.permissions ?? []).includes("productos.actualizar");
  const [resultados, setResultados] = useState<Resultado[]>([]);
  const [trabajando, setTrabajando] = useState(false);
  const [avance, setAvance] = useState({ hechas: 0, total: 0 });

  const elegir = async () => {
    const seleccion = await DocumentPicker.getDocumentAsync({
      type: ["image/jpeg", "image/png", "image/webp"],
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (seleccion.canceled || !seleccion.assets.length) return;
    const token = await secureStorage.get(TOKEN_KEY);
    if (!token) {
      Alert.alert("Sesión expirada", "Vuelve a iniciar sesión e inténtalo de nuevo.");
      return;
    }
    setTrabajando(true);
    setResultados([]);
    setAvance({ hechas: 0, total: seleccion.assets.length });
    const salida: Resultado[] = [];
    for (const [i, asset] of seleccion.assets.entries()) {
      const codigo = codigoArchivo(asset.name);
      try {
        await subir(asset, token);
        salida.push({ archivo: asset.name, codigo, estado: "subida" });
      } catch (error) {
        salida.push({
          archivo: asset.name,
          codigo,
          estado: "error",
          detalle: error instanceof Error ? error.message : "No se pudo subir.",
        });
      }
      setResultados([...salida]);
      setAvance({ hechas: i + 1, total: seleccion.assets.length });
    }
    setTrabajando(false);
  };

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={s.root}>
      <Card>
        <View style={s.heading}>
          <Icon name="images" color={colors.brand} size={24} />
          <Text style={s.title}>Fotos de productos</Text>
        </View>
        <Text style={s.body}>
          Selecciona varias imágenes. Cada archivo se asigna al producto cuyo SKU o código de barras
          coincida con su nombre, por ejemplo 7501234567890.jpg. Se aceptan JPG, PNG y WebP de hasta
          5 MB.
        </Text>
        {!puedeEditar ? (
          <Text style={s.body}>Tu usuario no tiene permiso para editar productos.</Text>
        ) : (
          <Button
            label="Elegir fotos"
            icon="image"
            busy={trabajando}
            disabled={trabajando}
            onPress={() => void elegir()}
          />
        )}
        {trabajando ? (
          <View style={s.progress}>
            <Loading />
            <Text style={s.body}>
              Subiendo {avance.hechas} de {avance.total}…
            </Text>
          </View>
        ) : null}
      </Card>
      {resultados.length > 0 ? (
        <Card style={{ marginTop: space.md }}>
          <Text style={s.title}>
            {resultados.filter((r) => r.estado === "subida").length} de {resultados.length} fotos
            listas
          </Text>
          {resultados.map((r, i) => (
            <View key={`${r.archivo}-${i}`} style={s.result}>
              <Icon
                name={r.estado === "subida" ? "checkmark-circle" : "alert-circle"}
                color={r.estado === "subida" ? colors.ok : colors.danger}
              />
              <View style={{ flex: 1 }}>
                <Text style={s.file} numberOfLines={1}>
                  {r.archivo}
                </Text>
                <Text style={s.body}>{r.estado === "subida" ? "Foto agregada" : r.detalle}</Text>
              </View>
            </View>
          ))}
        </Card>
      ) : null}
      <View style={{ height: space.xl }} />
    </ScrollView>
  );
}

const s = StyleSheet.create({
  root: { padding: space.lg },
  heading: { flexDirection: "row", alignItems: "center", gap: space.sm, marginBottom: space.sm },
  title: { color: colors.ink, fontSize: 17, fontWeight: "800" },
  body: { color: colors.muted, fontSize: 13, lineHeight: 19, marginBottom: space.md },
  progress: { marginTop: space.md, flexDirection: "row", alignItems: "center", gap: space.sm },
  result: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingVertical: space.sm,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
  file: { color: colors.ink, fontSize: 14, fontWeight: "600" },
});
