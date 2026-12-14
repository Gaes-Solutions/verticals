import { API_URL, TOKEN_KEY } from "@/config";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-store";
import { secureStorage } from "@/lib/storage";
import { type Sucursal, listSucursales } from "@/services/negocio";
import { colors, radius, space } from "@/theme";
import { Badge, Button, Card, EmptyState, Icon, Input, Loading } from "@/ui";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system";
import { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

type Asset = { id: string; declaredMime: string; status: string; createdAt: string };
type Publication = { id: string; title: string; status: string; endsAt: string };
type MediaData = { assets: Asset[]; publications: Publication[] };
type UploadSession = { id: string; assetId: string; status: string };
type UploadedAsset = { id: string; status: string };

function validateFile(file: DocumentPicker.DocumentPickerAsset): string {
  const mime = file.mimeType;
  if (!mime || !["image/jpeg", "image/png", "video/mp4"].includes(mime))
    throw new Error("Usa una imagen JPG/PNG o un video MP4.");
  const maxBytes = mime === "video/mp4" ? 50 * 1024 * 1024 : 8 * 1024 * 1024;
  if (!file.size || file.size > maxBytes)
    throw new Error(
      mime === "video/mp4"
        ? "El video debe pesar hasta 50 MB."
        : "La imagen debe pesar hasta 8 MB.",
    );
  return mime;
}

const statusLabel: Record<string, string> = {
  ready: "Listo",
  uploading: "Esperando archivo",
  validating: "En revisión",
  rejected: "Rechazado",
  expired: "Expirado",
  archived: "Archivado",
};

function uuid(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const n = Math.floor(Math.random() * 16);
    return (c === "x" ? n : (n & 3) | 8).toString(16);
  });
}

function fechaLocal(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

async function uploadMediaFile(
  file: DocumentPicker.DocumentPickerAsset,
  mime: string,
  token: string,
): Promise<UploadedAsset> {
  const session = await api.post<UploadSession>("/t/kioskos/media/uploads", {
    requestKey: uuid(),
    declaredBytes: file.size,
    contentType: mime,
  });
  const response = await FileSystem.uploadAsync(
    `${API_URL}/t/kioskos/media/uploads/${encodeURIComponent(session.id)}`,
    file.uri,
    {
      httpMethod: "PUT",
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
      sessionType: FileSystem.FileSystemSessionType.BACKGROUND,
    },
  );
  if (response.status < 200 || response.status >= 300) {
    let message = "No se pudo subir el archivo.";
    try {
      message = (JSON.parse(response.body) as { message?: string }).message ?? message;
    } catch {
      // Use the safe generic message if the server did not return JSON.
    }
    throw new Error(message);
  }
  return JSON.parse(response.body) as UploadedAsset;
}

async function chooseMediaFile(): Promise<{
  file: DocumentPicker.DocumentPickerAsset;
  mime: string;
} | null> {
  const picked = await DocumentPicker.getDocumentAsync({
    type: ["image/jpeg", "image/png", "video/mp4"],
    copyToCacheDirectory: true,
  });
  if (picked.canceled || !picked.assets[0]) return null;
  return { file: picked.assets[0], mime: validateFile(picked.assets[0]) };
}

export default function KioskoMedia() {
  const user = useAuth((state) => state.user);
  const [data, setData] = useState<MediaData>({ assets: [], publications: [] });
  const [branches, setBranches] = useState<Sucursal[]>([]);
  const [assetId, setAssetId] = useState("");
  const [branchIds, setBranchIds] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [startsAt, setStartsAt] = useState(fechaLocal(new Date(Date.now() + 60_000)));
  const [endsAt, setEndsAt] = useState(fechaLocal(new Date(Date.now() + 86_400_000)));
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canEdit =
    user?.isOwner === true || (user?.permissions ?? []).includes("configuracion.actualizar");

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const [media, locations] = await Promise.all([
        api.get<MediaData>("/t/kioskos/media"),
        listSucursales(),
      ]);
      setData(media);
      setBranches(locations);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudieron cargar los anuncios.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const pickUpload = async () => {
    let selected: Awaited<ReturnType<typeof chooseMediaFile>>;
    try {
      selected = await chooseMediaFile();
    } catch (e) {
      Alert.alert("Archivo no válido", e instanceof Error ? e.message : "Revisa el archivo.");
      return;
    }
    if (!selected) return;
    const { file, mime } = selected;
    const token = await secureStorage.get(TOKEN_KEY);
    if (!token) {
      Alert.alert("Sesión expirada", "Inicia sesión otra vez para subir el archivo.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const uploaded = await uploadMediaFile(file, mime, token);
      setAssetId(uploaded.id);
      setTitle(file.name.replace(/\.[^.]+$/, "").slice(0, 120));
      await refresh();
      Alert.alert(
        "Archivo recibido",
        "Se está inspeccionando. Podrás publicarlo cuando aparezca como Listo.",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo subir el archivo.");
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    if (!assetId || !title.trim() || branchIds.length === 0) {
      Alert.alert(
        "Faltan datos",
        "Elige un archivo listo, escribe un título y selecciona sucursales.",
      );
      return;
    }
    const starts = new Date(startsAt);
    const ends = new Date(endsAt);
    if (
      Number.isNaN(starts.getTime()) ||
      Number.isNaN(ends.getTime()) ||
      ends <= starts ||
      ends <= new Date()
    ) {
      Alert.alert(
        "Fechas no válidas",
        "La fecha final debe ser posterior a la inicial y estar en el futuro.",
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.post("/t/kioskos/media/publications", {
        assetId,
        title: title.trim(),
        branchIds,
        startsAt: starts.toISOString(),
        endsAt: ends.toISOString(),
      });
      setTitle("");
      setBranchIds([]);
      await refresh();
      Alert.alert("Anuncio publicado", "El kiosko lo mostrará durante el horario configurado.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo publicar el anuncio.");
    } finally {
      setBusy(false);
    }
  };

  const remove = (path: string, label: string) =>
    Alert.alert(label, "Esta acción se aplicará a los kioskos de inmediato.", [
      { text: "Volver", style: "cancel" },
      {
        text: label,
        style: "destructive",
        onPress: () => {
          setBusy(true);
          void api
            .del(path)
            .then(refresh)
            .catch((e) => setError(e instanceof Error ? e.message : "No se pudo completar."))
            .finally(() => setBusy(false));
        },
      },
    ]);

  if (loading) return <Loading />;
  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={s.root}>
      <Card>
        <Text style={s.title}>Anuncios: imágenes y videos</Text>
        <Text style={s.body}>
          Sube JPG/PNG de hasta 8 MB o MP4 H.264 de hasta 50 MB. El sistema inspecciona los archivos
          antes de permitir publicarlos.
        </Text>
        {error ? (
          <Text accessibilityRole="alert" style={s.error}>
            {error}
          </Text>
        ) : null}
        {canEdit ? (
          <Button
            label="Cargar imagen o video"
            icon="cloud-upload"
            busy={busy}
            disabled={busy}
            onPress={() => void pickUpload()}
          />
        ) : null}
        <Button
          label="Actualizar estado"
          icon="refresh"
          variant="outline"
          disabled={busy}
          onPress={() => void refresh()}
        />
      </Card>
      <Card style={{ marginTop: space.md }}>
        <Text style={s.section}>Archivos</Text>
        {!data.assets.length ? (
          <EmptyState icon="images-outline" title="Aún no hay archivos" />
        ) : (
          data.assets.map((asset) => (
            <Pressable
              key={asset.id}
              onPress={() => asset.status === "ready" && setAssetId(asset.id)}
              style={[s.asset, asset.id === assetId && s.selected]}
            >
              <View style={{ flex: 1 }}>
                <Text style={s.assetName}>{asset.declaredMime}</Text>
                <Text style={s.body}>{new Date(asset.createdAt).toLocaleString("es-MX")}</Text>
              </View>
              <Badge
                label={statusLabel[asset.status] ?? asset.status}
                tone={
                  asset.status === "ready"
                    ? "ok"
                    : asset.status === "rejected"
                      ? "danger"
                      : "neutral"
                }
              />
              {canEdit && asset.status !== "uploading" && asset.status !== "validating" ? (
                <Icon
                  name="trash-outline"
                  color={colors.danger}
                  onPress={() => remove(`/t/kioskos/media/assets/${asset.id}`, "Eliminar archivo")}
                />
              ) : null}
            </Pressable>
          ))
        )}
      </Card>
      <Card style={{ marginTop: space.md }}>
        {canEdit ? (
          <>
            <Text style={s.section}>Publicar anuncio</Text>
            <Input
              label="Título"
              value={title}
              onChangeText={setTitle}
              maxLength={120}
              placeholder="Promoción de temporada"
            />
            <Text style={s.label}>
              Archivo listo:{" "}
              {data.assets.find((a) => a.id === assetId)?.declaredMime ?? "selecciona uno arriba"}
            </Text>
            <Text style={s.label}>Sucursales</Text>
            {branches.map((branch) => {
              const selected = branchIds.includes(branch.id);
              return (
                <Pressable
                  key={branch.id}
                  style={s.branch}
                  onPress={() =>
                    setBranchIds((ids) =>
                      selected ? ids.filter((id) => id !== branch.id) : [...ids, branch.id],
                    )
                  }
                >
                  <Icon
                    name={selected ? "checkbox" : "square-outline"}
                    color={selected ? colors.brand : colors.faint}
                  />
                  <Text style={s.assetName}>{branch.nombre}</Text>
                </Pressable>
              );
            })}
            <Input
              label="Inicia (AAAA-MM-DD HH:mm)"
              value={startsAt}
              onChangeText={setStartsAt}
              placeholder="2026-10-20T09:00"
            />
            <Input
              label="Termina (AAAA-MM-DD HH:mm)"
              value={endsAt}
              onChangeText={setEndsAt}
              placeholder="2026-10-21T18:00"
            />
            <Button
              label="Publicar"
              icon="megaphone"
              busy={busy}
              disabled={busy}
              onPress={() => void publish()}
            />
          </>
        ) : (
          <Text style={s.body}>
            Tu usuario puede consultar anuncios, pero necesita el permiso de configuración para
            editarlos.
          </Text>
        )}
      </Card>
      <Card style={{ marginTop: space.md }}>
        <Text style={s.section}>Publicaciones</Text>
        {!data.publications.length ? (
          <EmptyState icon="megaphone-outline" title="Aún no hay anuncios" />
        ) : (
          data.publications.map((pub) => (
            <View key={pub.id} style={s.asset}>
              <View style={{ flex: 1 }}>
                <Text style={s.assetName}>{pub.title}</Text>
                <Text style={s.body}>
                  {pub.status === "withdrawn"
                    ? "Retirado"
                    : new Date(pub.endsAt) <= new Date()
                      ? "Finalizado"
                      : "Publicado"}{" "}
                  · hasta {new Date(pub.endsAt).toLocaleString("es-MX")}
                </Text>
              </View>
              {canEdit && pub.status === "published" ? (
                <Icon
                  name="close-circle-outline"
                  color={colors.danger}
                  onPress={() =>
                    remove(`/t/kioskos/media/publications/${pub.id}`, "Retirar anuncio")
                  }
                />
              ) : null}
            </View>
          ))
        )}
      </Card>
      <View style={{ height: space.xl }} />
    </ScrollView>
  );
}

const s = StyleSheet.create({
  root: { padding: space.lg },
  title: { color: colors.ink, fontSize: 18, fontWeight: "800", marginBottom: space.sm },
  section: { color: colors.ink, fontSize: 16, fontWeight: "800", marginBottom: space.md },
  body: { color: colors.muted, fontSize: 13, lineHeight: 19, marginBottom: space.sm },
  error: { color: colors.danger, fontSize: 13, marginVertical: space.sm },
  asset: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingVertical: space.sm,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
  selected: {
    backgroundColor: colors.brandLight,
    borderRadius: radius.md,
    paddingHorizontal: space.sm,
  },
  assetName: { color: colors.ink, fontWeight: "600", fontSize: 14 },
  label: { color: colors.text, fontSize: 13, marginVertical: space.xs },
  branch: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm },
});
