# Limpieza de registros públicos sin verificar

## Estado

Pendiente operativo; no ejecutar borrado automático todavía.

El registro público crea un tenant y su esquema antes de confirmar el correo. La fila `TenantOwnerEmailVerification` permite identificar el estado y la expiración, pero la relación solo garantiza cascada en master. No hay una operación de ciclo de vida de producción que retire con seguridad el esquema tenant y todos sus datos asociados.

El comando interno `deleteEmptyTenant` de `packages/db/src/cli/tenant.ts` no es suficiente como política de limpieza automática: su inventario de tablas de negocio es incompleto para las verticales, kioscos, tienda online y referencias cross-tenant. No debe invocarse automáticamente para liberar slugs.

## Tarea previa a automatizar

Implementar y probar un limpiador idempotente que, para cada verificación sin `verifiedAt` ni `activatedAt` y con `expiresAt` vencido por al menos 7 días:

1. Reclame la fila con lock/claim transaccional en master para evitar competir con una confirmación o un reenvío.
2. Compruebe que no existe actividad ni referencias asociadas en todas las tablas tenant y master, mediante un inventario mantenido por vertical; cualquier dato desconocido o error debe bloquear el borrado.
3. Desconecte el cliente tenant, retire el esquema y borre tenant/subscription/verificación en una operación recuperable, con auditoría sin guardar el correo ni tokens.
4. Libere el slug solo después de que el borrado de esquema y relaciones haya terminado correctamente.
5. Pruebe: vencimiento, tenant con una fila en cada tabla de negocio relevante, carrera entre cleanup y verify/resend, reintento tras fallo parcial y protección contra alta ya verificada.

Hasta que esto exista, las altas abandonadas pueden reservar slugs y conservar datos de contacto indefinidamente. La política temporal es conservarlas y resolverlas caso por caso con revisión de referencias; no borrar solo la fila master ni el registro de verificación.
