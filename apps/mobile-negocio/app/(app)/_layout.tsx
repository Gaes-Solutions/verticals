import { useAuth } from "@/lib/auth-store";
import { colors } from "@/theme";
import { Icon, type IconName } from "@/ui";
import { Redirect, Tabs } from "expo-router";

export default function AppLayout() {
  const { status, user } = useAuth();
  if (status !== "signedIn") return <Redirect href="/login" />;

  const puede = (perm: string) =>
    user?.isOwner === true || (user?.permissions ?? []).includes(perm);

  const tab =
    (name: IconName) =>
    ({ color, size }: { color: string; size: number }) => (
      <Icon name={name} size={size} color={color} />
    );

  const hidden = { href: null } as const;

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: colors.brand,
        tabBarInactiveTintColor: colors.faint,
        headerStyle: { backgroundColor: colors.card },
        headerTitleStyle: { color: colors.ink, fontWeight: "800" },
        tabBarStyle: { borderTopColor: colors.line, backgroundColor: colors.card },
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Inicio", tabBarIcon: tab("home") }} />
      <Tabs.Screen
        name="cobrar"
        options={{
          title: "Cobrar",
          tabBarIcon: tab("cart"),
          href: puede("ventas.crear") ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="ventas"
        options={{
          title: "Ventas",
          tabBarIcon: tab("receipt"),
          href: puede("ventas.leer") ? undefined : null,
        }}
      />
      <Tabs.Screen name="menu" options={{ title: "Menú", tabBarIcon: tab("grid") }} />
      <Tabs.Screen name="cuenta" options={{ title: "Cuenta", tabBarIcon: tab("person-circle") }} />

      {/* Rutas fuera de la barra (se abren desde el Menú) */}
      <Tabs.Screen name="inventario" options={{ ...hidden, title: "Inventario" }} />
      <Tabs.Screen name="productos" options={{ ...hidden, title: "Productos" }} />
      <Tabs.Screen name="fotos" options={{ ...hidden, title: "Fotos de productos" }} />
      <Tabs.Screen name="etiquetas" options={{ ...hidden, title: "Etiquetas y códigos" }} />
      <Tabs.Screen name="reportes" options={{ ...hidden, title: "Reportes" }} />
      <Tabs.Screen name="pedidos" options={{ ...hidden, title: "Pedidos" }} />
      <Tabs.Screen name="clientes" options={{ ...hidden, title: "Clientes" }} />
      <Tabs.Screen name="devoluciones" options={{ ...hidden, title: "Devoluciones" }} />
      <Tabs.Screen name="compras" options={{ ...hidden, title: "Compras" }} />
      <Tabs.Screen name="precios" options={{ ...hidden, title: "Precios" }} />
      <Tabs.Screen name="promociones" options={{ ...hidden, title: "Promociones" }} />
      <Tabs.Screen name="monedero" options={{ ...hidden, title: "Monedero" }} />
      <Tabs.Screen name="comisiones" options={{ ...hidden, title: "Comisiones" }} />
      <Tabs.Screen name="cfdi" options={{ ...hidden, title: "Facturas" }} />
      <Tabs.Screen name="contabilidad" options={{ ...hidden, title: "Contabilidad" }} />
      <Tabs.Screen name="usuarios" options={{ ...hidden, title: "Usuarios y roles" }} />
      <Tabs.Screen name="seguridad" options={{ ...hidden, title: "Seguridad" }} />
      <Tabs.Screen name="configuracion" options={{ ...hidden, title: "Configuración" }} />
      <Tabs.Screen name="kioskos" options={{ ...hidden, title: "Kioskos de precios" }} />
      <Tabs.Screen name="kiosko-media" options={{ ...hidden, title: "Anuncios de kiosko" }} />
      <Tabs.Screen name="cxc" options={{ ...hidden, title: "Cuentas por cobrar" }} />
      <Tabs.Screen name="cobros" options={{ ...hidden, title: "Cobros / Links" }} />
      <Tabs.Screen name="ayuda" options={{ ...hidden, title: "Ayuda" }} />
      <Tabs.Screen name="clientes-b2b" options={{ ...hidden, title: "Clientes B2B" }} />
      <Tabs.Screen name="tienda" options={{ ...hidden, title: "Tienda" }} />
      <Tabs.Screen name="resenas" options={{ ...hidden, title: "Reseñas" }} />
      <Tabs.Screen name="preguntas" options={{ ...hidden, title: "Preguntas" }} />
      <Tabs.Screen name="envios" options={{ ...hidden, title: "Envíos" }} />
      <Tabs.Screen
        name="inventario-insights"
        options={{ ...hidden, title: "Insights inventario" }}
      />
      <Tabs.Screen name="automatizaciones" options={{ ...hidden, title: "Automatizaciones" }} />
      <Tabs.Screen name="dominio-b2b" options={{ ...hidden, title: "Dominio B2B" }} />
      <Tabs.Screen name="suscripcion" options={{ ...hidden, title: "Suscripción" }} />
      <Tabs.Screen name="importador" options={{ ...hidden, title: "Importar" }} />
      <Tabs.Screen name="guia" options={{ ...hidden, title: "Guía de inicio" }} />
    </Tabs>
  );
}
