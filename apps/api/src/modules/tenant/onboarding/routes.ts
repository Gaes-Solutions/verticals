import { PERMISSIONS } from "@gaespos/permissions";
import type { FastifyPluginAsync } from "fastify";

/**
 * Guía de inicio: estado de los pasos de configuración del tenant. La UI usa
 * `pasos` para palomear automáticamente y `vertical` para elegir qué pasos mostrar.
 */
const onboardingRoutes: FastifyPluginAsync = async (app) => {
  app.get("/", async (req) => {
    req.requirePerm(PERMISSIONS.CONFIGURACION_LEER);
    const p = req.tenantPrisma;
    const [
      productos,
      productosPublicados,
      listas,
      clientesB2b,
      usuarios,
      usuariosMfa,
      comisiones,
      ventas,
      inventarios,
      movimientosInventario,
      configSeguridad,
      passkeys,
      configTienda,
      zonasConTarifas,
      sucursal,
    ] = await Promise.all([
      p.producto.count({ where: { isActive: true, archivedAt: null } }),
      p.productoPublicado.count({
        where: { isPublicado: true, producto: { isActive: true, archivedAt: null } },
      }),
      p.listaPrecio.count({ where: { isDefault: false, isActive: true } }),
      p.clienteB2b.count({ where: { isActive: true } }),
      p.usuario.count({
        where: { isActive: true, roles: { some: { rol: { isActive: true } } } },
      }),
      p.usuario.count({
        where: {
          isActive: true,
          mfaEnabled: true,
          mfaVerifiedAt: { not: null },
          roles: { some: { rol: { isActive: true } } },
        },
      }),
      p.reglaComision.count({ where: { isActive: true } }),
      p.venta.count({ where: { estado: "cobrada" } }),
      p.inventarioSucursal.count({
        where: {
          sucursal: { isActive: true, archivedAt: null },
          variante: {
            isActive: true,
            archivedAt: null,
            producto: { isActive: true, archivedAt: null },
          },
        },
      }),
      p.inventarioMovimiento.count(),
      p.configSeguridad.findFirst({ select: { require2faTodos: true, require2faRoles: true } }),
      app.masterPrisma.webauthnCredential.count({ where: { tenantSlug: req.tenantSlug } }),
      p.configTiendaEcommerce.findFirst({ select: { activa: true } }),
      p.zonaEnvio.count({ where: { isActive: true, tarifas: { some: { isActive: true } } } }),
      p.sucursal.findFirst({
        where: { isActive: true, archivedAt: null },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        select: { nombre: true, direccion: true },
      }),
    ]);

    const tenant = await app.masterPrisma.tenant.findUnique({
      where: { slug: req.tenantSlug },
      select: { vertical: true },
    });

    return {
      vertical: tenant?.vertical ?? "otro",
      pasos: {
        // Keep these keys aligned with the checklist in mobile-negocio/app/(app)/guia.tsx.
        seguridad:
          (configSeguridad?.require2faTodos ?? false) ||
          (configSeguridad?.require2faRoles.length ?? 0) > 0 ||
          passkeys > 0 ||
          (usuarios > 0 && usuariosMfa === usuarios),
        datosNegocio: Boolean(sucursal?.nombre.trim()) && direccionCompleta(sucursal?.direccion),
        productos: productos > 0 || productosPublicados > 0,
        inventario: inventarios > 0 || movimientosInventario > 0,
        listaPrecios: listas > 0,
        clientesB2b: clientesB2b > 0,
        vendedores: usuarios > 1,
        comisiones: comisiones > 0,
        tienda: configTienda?.activa ?? false,
        envios: zonasConTarifas > 0,
        primeraVenta: ventas > 0,
      },
      conteos: {
        productos,
        productosPublicados,
        listas,
        clientesB2b,
        ventas,
        inventarios,
        movimientosInventario,
        zonasConTarifas,
      },
    };
  });
};

function direccionCompleta(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const direccion = value as Record<string, unknown>;
  const texto = (key: string) => (typeof direccion[key] === "string" ? direccion[key].trim() : "");
  return Boolean(
    texto("calle") && (texto("municipio") || texto("ciudad")) && /^[0-9]{5}$/.test(texto("cp")),
  );
}

export default onboardingRoutes;
