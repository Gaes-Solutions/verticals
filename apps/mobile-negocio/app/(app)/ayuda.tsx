import { colors, space } from "@/theme";
import { Button, Card, Icon, Input } from "@/ui";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

const ARTICULOS = [
  {
    id: "productos",
    titulo: "Crear o editar productos",
    resumen: "Agrega productos, precios y códigos al catálogo.",
    pasos: [
      "Abre Productos y toca el botón +.",
      "Captura nombre, SKU y precio.",
      "Guarda; el inventario y la publicación se configuran en sus pantallas.",
    ],
    ruta: "/(app)/productos",
    accion: "Abrir Productos",
  },
  {
    id: "inventario",
    titulo: "Actualizar existencias",
    resumen: "Registra entradas de mercancía por sucursal.",
    pasos: [
      "Abre Inventario.",
      "Elige la sucursal y el producto.",
      "Indica cantidad y motivo para guardar el movimiento.",
    ],
    ruta: "/(app)/inventario",
    accion: "Abrir Inventario",
  },
  {
    id: "cobros",
    titulo: "Cobrar a distancia",
    resumen: "Genera links para anticipos o ventas por WhatsApp.",
    pasos: [
      "Abre Cobros / Links y toca Nuevo.",
      "Escribe concepto y monto; cliente y teléfono son opcionales.",
      "Comparte el link generado. El cliente paga en la tienda en línea.",
    ],
    ruta: "/(app)/cobros",
    accion: "Abrir Cobros",
  },
  {
    id: "etiquetas",
    titulo: "Imprimir etiquetas",
    resumen: "Prepara códigos de barras y QR para escanear productos.",
    pasos: [
      "Busca por nombre, SKU o código.",
      "Agrega productos y ajusta cuántas etiquetas necesitas.",
      "Elige tamaño, precio y QR; toca Imprimir para elegir una impresora o guardar PDF.",
    ],
    ruta: "/(app)/etiquetas",
    accion: "Abrir Etiquetas",
  },
  {
    id: "fotos",
    titulo: "Subir fotos de productos",
    resumen: "Carga fotos por lote usando el SKU como nombre de archivo.",
    pasos: [
      "Nombra cada imagen con el SKU o código de barras del producto.",
      "Selecciona JPG, PNG o WebP de hasta 5 MB.",
      "Revisa el resultado de cada foto; las que no coincidan muestran el motivo.",
    ],
    ruta: "/(app)/fotos",
    accion: "Abrir Fotos",
  },
  {
    id: "kioskos",
    titulo: "Publicar anuncios en kioskos",
    resumen: "Programa imágenes o videos para las tablets de tu tienda.",
    pasos: [
      "Sube JPG/PNG o MP4 y espera que termine la inspección.",
      "Selecciona el archivo listo, sucursales y vigencia.",
      "Publica; puedes retirar el anuncio desde la lista.",
    ],
    ruta: "/(app)/kiosko-media",
    accion: "Abrir Anuncios",
  },
  {
    id: "usuarios",
    titulo: "Administrar usuarios y permisos",
    resumen: "Invita personal y limita el acceso a las funciones de cada rol.",
    pasos: [
      "Abre Usuarios y roles.",
      "Crea el usuario y asigna únicamente los permisos que necesita.",
      "Revisa que sus sucursales asignadas sean correctas.",
    ],
    ruta: "/(app)/usuarios",
    accion: "Abrir Usuarios",
  },
  {
    id: "seguridad",
    titulo: "Proteger tu cuenta",
    resumen: "Activa verificación adicional y acceso biométrico.",
    pasos: [
      "Abre Seguridad para configurar autenticación de dos factores.",
      "En Cuenta puedes activar la huella o Face ID del dispositivo.",
      "La biometría protege el inicio en este teléfono y no reemplaza la contraseña.",
    ],
    ruta: "/(app)/seguridad",
    accion: "Abrir Seguridad",
  },
];

export default function Ayuda() {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const articles = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("es-MX");
    return q
      ? ARTICULOS.filter((item) =>
          `${item.titulo} ${item.resumen} ${item.pasos.join(" ")}`
            .toLocaleLowerCase("es-MX")
            .includes(q),
        )
      : ARTICULOS;
  }, [query]);

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={s.root}>
      <Text style={s.heading}>¿En qué te ayudamos?</Text>
      <Text style={s.subtitle}>Busca una tarea o abre una guía rápida.</Text>
      <Input
        label="Buscar en la ayuda"
        value={query}
        onChangeText={setQuery}
        icon="search"
        placeholder="Ej. etiquetas, cobros, permisos"
      />
      <View style={{ height: space.md }} />
      {articles.map((item) => {
        const expanded = open === item.id;
        return (
          <Card key={item.id} style={s.card}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setOpen(expanded ? null : item.id)}
              style={s.titleRow}
            >
              <View style={{ flex: 1 }}>
                <Text style={s.title}>{item.titulo}</Text>
                <Text style={s.summary}>{item.resumen}</Text>
              </View>
              <Icon name={expanded ? "chevron-up" : "chevron-down"} color={colors.brand} />
            </Pressable>
            {expanded ? (
              <View style={s.details}>
                {item.pasos.map((step, index) => (
                  <View key={step} style={s.step}>
                    <Text style={s.number}>{index + 1}</Text>
                    <Text style={s.stepText}>{step}</Text>
                  </View>
                ))}
                <Button
                  label={item.accion}
                  icon="arrow-forward"
                  variant="outline"
                  onPress={() => router.push(item.ruta as never)}
                />
              </View>
            ) : null}
          </Card>
        );
      })}
      {articles.length === 0 ? (
        <Text style={s.empty}>
          No encontré una guía con esas palabras. Prueba con otro término.
        </Text>
      ) : null}
      <View style={{ height: space.xl }} />
    </ScrollView>
  );
}

const s = StyleSheet.create({
  root: { padding: space.lg },
  heading: { color: colors.ink, fontSize: 22, fontWeight: "800" },
  subtitle: { color: colors.muted, fontSize: 14, marginTop: space.xs, marginBottom: space.md },
  card: { marginBottom: space.sm },
  titleRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { color: colors.ink, fontSize: 15, fontWeight: "700" },
  summary: { color: colors.muted, fontSize: 13, marginTop: 4 },
  details: {
    borderTopWidth: 1,
    borderTopColor: colors.line,
    marginTop: space.md,
    paddingTop: space.md,
    gap: space.sm,
  },
  step: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  number: { color: colors.brand, fontWeight: "800", width: 20 },
  stepText: { color: colors.text, flex: 1, fontSize: 13, lineHeight: 19 },
  empty: { color: colors.muted, textAlign: "center", padding: space.lg },
});
