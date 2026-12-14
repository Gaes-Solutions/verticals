# Vertical de tienda (Retail)

**Propósito:** definir qué debe ofrecer GaesSoft a un comercio que administra ventas, inventario y sucursales, y que además puede vender por internet y usar kioscos en el local.

**Alcance acordado:** tienda minorista tipo Eleventa, con POS, tienda online vinculada al inventario del negocio y kioscos. Esta guía reúne la definición funcional y señala las áreas del código que la implementan. No certifica por sí sola que cada integración externa o periférico esté listo para producción.

**Revisión:** 21 de noviembre de 2026.

## 1. Resultado para el comercio

El negocio configura su tienda una vez y opera desde un mismo tenant:

- Administra sucursales, cajas, usuarios, productos, variantes, precios, promociones e inventario.
- Cobra ventas presenciales desde el POS.
- Publica en la tienda online los productos que elija y atiende pedidos digitales.
- Consulta precios en kioscos del establecimiento.
- Revisa la actividad y el inventario por sucursal.

El catálogo y el inventario pertenecen al negocio. POS, comercio online y kiosco son canales con permisos y operaciones distintos; no deben mantener copias independientes del producto o del precio.

## 2. Verticales relacionadas

El código distingue estas verticales de comercio:

| Código | Uso |
|---|---|
| `retail_mayoreo` | Comercio minorista y, cuando se habilita, venta mayorista, listas de precio y operación B2B. Es el foco de esta guía. |
| `abarrotes` | Comercio de abarrotes que reutiliza la base retail y puede habilitar funciones específicas, como venta por peso y recargas. |

La vertical determina las plantillas de roles, áreas de permisos y módulos aplicables. No debe asignarse una vertical clínica a un comercio retail para habilitar funciones de tienda.

## 3. Roles de una tienda

Para `retail_mayoreo` y `abarrotes`, las plantillas vigentes de tienda son seis:

| Código | Nombre | Uso esperado |
|---|---|---|
| `dueno` | Dueño | Administra el tenant y decide la configuración general del negocio. Su acceso SaaS y facturación de la plataforma se rigen por controles separados. |
| `gerente` | Gerente | Supervisa la operación y administra las tareas que el preset le permite, como ventas, caja, inventario, reportes y equipo. |
| `cajero` | Cajero | Opera el POS, cobra y realiza las acciones de caja y venta permitidas; no emite CFDI por defecto. |
| `vendedor` | Vendedor | Atiende ventas y clientes; puede usar funciones comerciales como cotizaciones y comisiones propias según los permisos habilitados. |
| `almacen` | Almacén | Gestiona catálogo e inventario, recepciones y movimientos que autorice su rol. |
| `contador_interno` | Contador interno | Consulta información financiera y trabaja con CFDI y despacho contable; el preset no le da acceso al POS. |

Los roles `medico`, `enfermera` y `recepcion` corresponden a verticales de salud y **no pertenecen a la tienda retail**. El alta de tenant aplica las plantillas correspondientes a su vertical y desactiva los presets de otras verticales. Los permisos efectivos también se filtran por vertical.

El dueño puede crear roles personalizados dentro del catálogo de permisos que le corresponde. Los roles de superadmin, soporte y cobranza pertenecen al equipo de GaesSoft, no al personal de la tienda.

Los cambios a las plantillas se llevan primero al catálogo master con `pnpm --filter @gaespos/api roles:seed-templates -- --dry-run`; aplica con `--apply --confirm=SEED-ROLE-TEMPLATES`. Después, previsualiza la actualización de tenants con `pnpm --filter @gaespos/api roles:sync-presets -- --dry-run`; el modo `--apply --confirm=SYNC-ALL-TENANT-PRESET-ROLES` actualiza permisos de roles preset y desactiva presets obsoletos; no modifica roles personalizados (`isPreset=false`). Ambos comandos requieren ejecutar contra el proyecto/ambiente correcto. Revisa los reportes y ten un respaldo restaurable antes de aplicar en un entorno compartido. Si no hay plantillas activas para una vertical, el sync se detiene sin desactivar roles. El sync recorre tenants en orden y no tiene una transacción global: si falla a mitad, arregla la causa y vuelve a correr; es idempotente. Los tokens de acceso emitidos antes del cambio conservan sus permisos hasta que expiren o se renueven.

### Roles frente a otros accesos

- El comprador online es una identidad de cliente, no un rol de empleado.
- Un kiosco es un dispositivo registrado con credenciales limitadas; no debe iniciar sesión como dueño, cajero ni usuario humano.
- La cuenta de cobro SaaS del negocio tiene controles propios y no convierte al usuario en superadmin de GaesSoft.

## 4. Canales y responsabilidades

| Canal | Quién lo usa | Responsabilidad |
|---|---|---|
| Panel de negocio | Dueño, gerente y personal autorizado | Configurar el comercio, usuarios, catálogo, inventario, tienda online y kioscos. |
| POS | Cajero, vendedor y usuarios autorizados | Abrir caja, localizar productos, cobrar, emitir comprobante y registrar la venta. |
| Tienda online | Compradores | Consultar el catálogo publicado, armar carrito y crear pedidos según la configuración de compra y entrega del negocio. |
| Kiosco | Comprador en el local | Escanear un producto y consultar su información y precio vigente. La app actual es un verificador de precios, no una caja de autocobro. |

Una venta presencial se registra como venta y actualiza el inventario de la sucursal correspondiente. Una compra online se registra como pedido y sigue el ciclo de estados del comercio electrónico; su confirmación, reserva o descuento de existencias debe obedecer las reglas del módulo de pedidos. El kiosco consulta información y no modifica ventas ni inventario.

```mermaid
flowchart LR
  A[Catálogo y precios del tenant] --> B[POS]
  A --> C[Tienda online]
  A --> D[Kiosco verificador]
  E[Inventario por sucursal] --> B
  E --> C
  E --> D
  B --> F[Venta presencial]
  C --> G[Pedido online]
  D --> H[Consulta de precio]
```

## 5. Catálogo, precios e inventario

- El producto puede tener variantes, códigos de barras e imágenes. El POS y el kiosco deben identificar el mismo producto o variante.
- Las existencias se administran por sucursal; los movimientos permiten rastrear ventas, recepciones, ajustes, devoluciones y transferencias.
- Los precios pueden depender de listas, clientes, promociones o cantidad según las funciones habilitadas en la vertical.
- La tienda online solo expone productos que el comercio publique y configure como disponibles para ese canal.
- El kiosco usa la información y el precio del catálogo del comercio. No mantiene una lista comercial separada.
- Si el negocio opera más de una sucursal, se debe verificar qué sucursal surte cada pedido online y cómo se presenta la disponibilidad.

No se debe confirmar un pedido, pago o cambio de inventario solo porque una pantalla muestre éxito: el estado final debe corresponder al registro persistido en el backend.

## 6. Kioscos

En esta vertical, “kiosco” significa el verificador de precios del local:

1. La tienda registra el dispositivo y lo vincula a su tenant y sucursal.
2. El kiosco usa un token de dispositivo, separado de las credenciales de empleados.
3. El cliente escanea un código y ve el resultado, precio vigente o aviso claro de producto no encontrado.
4. La aplicación puede volver al contenido de reposo configurado para el kiosco.

El modo de autocobro —carrito, pago y emisión de venta sin cajero— es otro producto y no debe darse por incluido en el verificador actual. Para esa capacidad se requerirían permisos, flujo de pago, prevención de fraude, cancelaciones y soporte de hardware propios.

## 7. Alta y configuración recomendadas

Para preparar una tienda nueva:

1. Crear el tenant con vertical `retail_mayoreo` o `abarrotes` según el giro.
2. Confirmar que el usuario dueño entra al tenant correcto y tiene rol de dueño.
3. Revisar sucursal, dirección, cajas y datos comerciales.
4. Crear productos, variantes, códigos, imágenes, precios y existencias iniciales por sucursal.
5. Crear usuarios y asignar únicamente los roles que necesite cada persona.
6. Configurar impuestos, CFDI, descuentos, medios de pago y políticas de devolución que correspondan.
7. Activar la tienda online, publicar productos y definir método de entrega, recogida, horarios y reglas de pedido.
8. Verificar que la tienda online usa el catálogo y stock correctos.
9. Registrar cada kiosco con su token de dispositivo y sucursal; comprobar escaneo, precio y manejo de errores.
10. Ejecutar ventas y pedidos de prueba en staging antes de habilitar producción.

Las credenciales de Stripe, Conekta, Facturama, correo, dominio y logística se configuran aparte. Tener el módulo en pantalla no demuestra que el proveedor esté conectado ni que haya pasado una transacción real de prueba.

## 8. Criterios de aceptación para piloto

### Accesos y separación

- [ ] Una cuenta de una tienda no puede consultar información de otro tenant.
- [ ] El cajero no puede administrar sucursales, roles o configuración reservada al dueño.
- [ ] Almacén, vendedor y contador ven únicamente las funciones permitidas por su rol.
- [ ] Los roles clínicos no aparecen en la administración de usuarios de una tienda retail.
- [ ] El kiosco funciona con identidad de dispositivo y no con una cuenta humana.

### Operación de tienda

- [ ] Crear producto, variante, código de barras, imagen, precio y stock inicial.
- [ ] Cobrar una venta POS de prueba y comprobar la caja, el ticket y el movimiento de inventario.
- [ ] Probar una devolución autorizada y comprobar que el inventario y los registros reflejan el resultado esperado.
- [ ] Probar productos con varias sucursales y confirmar que el stock no se mezcla.

### Tienda online

- [ ] Publicar un producto y comprobar que aparece en la tienda correcta.
- [ ] Crear un pedido con cada método de entrega habilitado y revisar su estado persistido.
- [ ] Repetir o reenviar una solicitud de pedido y comprobar que no duplica pedidos ni ventas.
- [ ] Confirmar que el inventario y la sucursal de surtido siguen las reglas configuradas.
- [ ] Si no hay proveedor de pago, presentar claramente el método disponible sin pedir datos de tarjeta.

### Kiosco

- [ ] Escanear un código válido y mostrar el precio vigente del producto.
- [ ] Escanear un código desconocido y ofrecer un mensaje que permita continuar.
- [ ] Confirmar que el dispositivo no puede leer ni modificar datos fuera de su tenant y sucursal.
- [ ] Probar reconexión de red y el comportamiento offline que admita la versión entregada.

### Producción

- [ ] Verificar dominio y TLS.
- [ ] Validar correo transaccional, proveedor de cobro y CFDI en los entornos correspondientes.
- [ ] Comprobar respaldo, restauración y rollback antes de anunciar disponibilidad comercial.

## 9. Límites de alcance de esta guía

Esta vertical cubre la administración de un comercio, sus ventas presenciales, el catálogo online asociado y kioscos verificadores. No incluye expediente médico, pacientes, citas clínicas ni roles de salud. Tampoco implica autocobro en kiosco, disponibilidad offline completa, compatibilidad certificada con todo periférico ni activación automática de proveedores externos; cada capacidad debe comprobarse por separado.

La vertical `abarrotes` comparte roles y núcleo retail, pero funciones como balanzas, venta fraccionada, recargas y fiado deben tener criterios de aceptación propios. Las funciones B2B de `retail_mayoreo` —listas por nivel o cliente, cotizaciones, crédito y comisiones— también requieren pruebas propias cuando se vendan con ese plan.

## 10. Mapa de implementación y documentación

### Código principal

- Verticales de tenant: `packages/db/prisma/master/schema.prisma`.
- Plantillas de roles: `packages/permissions/src/preset-roles.ts` y `packages/db/src/seed-role-plantillas.ts`.
- Aplicación y filtrado de plantillas por vertical: `packages/db/src/role-plantilla-sync.ts`.
- Consulta y edición de roles de tenant: `apps/api/src/modules/tenant/roles/routes.ts`.
- Productos: `apps/api/src/modules/tenant/productos/`.
- Inventario: `apps/api/src/modules/tenant/inventario/`.
- Ventas: `apps/api/src/modules/tenant/ventas/`.
- Configuración de tienda y dominios: `apps/api/src/modules/tenant/ecommerce-config/`.
- Pedidos online: `apps/api/src/modules/tenant/pedidos-ecommerce/` y `apps/api/src/modules/storefront/tienda-web.ts`.
- Kiosco y autenticación de dispositivo: `apps/api/src/modules/tenant/kiosko/`.

### Documentos relacionados

- [Plan de lanzamiento Retail](plan-lanzamiento-retail.md)
- [Verticales y alcance general](analisis/02-verticales-y-alcance.md)
- [Flujo del cajero retail](analisis/03-flujos/01-cajero-retail.md)
- [Flujo del cajero de abarrotes](analisis/03-flujos/02-cajero-abarrotes.md)
- [Flujo del vendedor mayorista](analisis/03-flujos/03-vendedor-mayoreo.md)
- [Usuarios, roles, sucursales y cajas](analisis/04-modelo-datos/4.6-usuarios-sucursales.md)
- [Productos e inventario](analisis/04-modelo-datos/4.7-productos-inventario.md)
- [Ecommerce](analisis/04-modelo-datos/4.21-ecommerce.md)
- [Plan del kiosco verificador](plan-kiosko-verificador-precios.md)
- [Hardware](analisis/06-hardware.md)
- [Respaldo y rollback](respaldo-y-rollback.md)

**Regla de mantenimiento:** cuando cambien roles, permisos, canales o el ciclo de pedidos, actualizar esta guía y los criterios de aceptación. Si una descripción aquí no coincide con el comportamiento real, registrar el hallazgo y corregir código o documentación antes de anunciar la capacidad como disponible.
