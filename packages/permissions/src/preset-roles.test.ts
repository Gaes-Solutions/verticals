import { describe, expect, it } from "vitest";
import { categoryAppliesToVertical, isKnownPermission, permissionMeta } from "./catalog.js";
import { PRESET_ROLES_RETAIL } from "./preset-roles.js";

describe("PRESET_ROLES_RETAIL", () => {
  it("códigos son únicos", () => {
    const codes = PRESET_ROLES_RETAIL.map((r) => r.codigo);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("incluye los roles base retail", () => {
    const codes = PRESET_ROLES_RETAIL.map((r) => r.codigo);
    expect(codes).toEqual(
      expect.arrayContaining([
        "dueno",
        "gerente",
        "cajero",
        "vendedor",
        "almacen",
        "contador_interno",
      ]),
    );
  });

  it("dueno tiene wildcard", () => {
    const dueno = PRESET_ROLES_RETAIL.find((r) => r.codigo === "dueno");
    expect(dueno?.permisos).toEqual(["*"]);
  });

  it("cada permiso (excepto '*') es un código conocido del catálogo", () => {
    for (const role of PRESET_ROLES_RETAIL) {
      for (const p of role.permisos) {
        if (p === "*") continue;
        expect(isKnownPermission(p), `rol=${role.codigo} permiso=${p}`).toBe(true);
      }
    }
  });

  it("cajero tiene POS y caja, y no administra facturación fiscal", () => {
    const cajero = PRESET_ROLES_RETAIL.find((r) => r.codigo === "cajero");
    expect(cajero).toBeDefined();
    const permisos = cajero?.permisos ?? [];
    expect(permisos).toContain("pos.usar");
    expect(permisos).toContain("caja.abrir");
    expect(permisos).toContain("caja.cerrar");
    expect(permisos).not.toContain("ventas.aplicar_descuento_alto");
    expect(permisos).not.toContain("cfdi.cancelar");
    expect(permisos).not.toContain("cfdi.emitir");
    expect(permisos).toContain("cxc.cobrar");
    expect(permisos).toContain("apartados.abonar");
    expect(permisos).toContain("recargas.vender");
  });

  it("gerente no administra roles ni puede forzar cierres o perdonar saldos", () => {
    const gerente = PRESET_ROLES_RETAIL.find((r) => r.codigo === "gerente");
    const permisos = gerente?.permisos ?? [];
    expect(permisos).toContain("inventario.ajustar");
    expect(permisos).not.toContain("usuarios.asignar_rol");
    expect(permisos).not.toContain("usuarios.reset_password");
    expect(permisos).not.toContain("caja.cerrar_forzoso");
    expect(permisos).not.toContain("cxc.condonar");
    expect(permisos).not.toContain("cfdi.cancelar");
    expect(
      permisos.some((permission) => {
        const category = permissionMeta(permission).category;
        return (
          !categoryAppliesToVertical(category, "retail_mayoreo") &&
          !categoryAppliesToVertical(category, "abarrotes")
        );
      }),
    ).toBe(false);
  });

  it("vendedor conserva venta y cotización sin caja, campañas ni cobro de crédito", () => {
    const vendedor = PRESET_ROLES_RETAIL.find((r) => r.codigo === "vendedor");
    const permisos = vendedor?.permisos ?? [];
    expect(permisos).toContain("ventas.crear");
    expect(permisos).toContain("ventas.cotizar");
    expect(permisos).toContain("comisiones.leer_propias");
    expect(permisos).not.toContain("ventas.devolver");
    expect(permisos).not.toContain("cxc.cobrar");
    expect(permisos).not.toContain("campanas.gestionar");
    expect(permisos).not.toContain("cfdi.emitir");
  });

  it("contador no puede cobrar, cancelar CFDI ni autorizar compras", () => {
    const contador = PRESET_ROLES_RETAIL.find((r) => r.codigo === "contador_interno");
    const permisos = contador?.permisos ?? [];
    expect(permisos).toContain("reportes.financieros");
    expect(permisos).toContain("diot.generar");
    expect(permisos).not.toContain("cxc.cobrar");
    expect(permisos).not.toContain("cfdi.cancelar");
    expect(permisos).not.toContain("cfdis_recibidos.cancelar");
    expect(permisos).not.toContain("compras.oc.autorizar");
  });
});
