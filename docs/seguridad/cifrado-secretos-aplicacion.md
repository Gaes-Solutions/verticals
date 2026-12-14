# Cifrado de secretos recuperables

GaesSoft cifra en la aplicación los secretos que necesita recuperar para operar: semillas TOTP de usuarios tenant, administradores de plataforma y partners, y credenciales de proveedor de recargas. Usa AES-256-GCM con nonce aleatorio de 96 bits, tag de autenticación de 128 bits y contexto autenticado ligado al tipo de registro. El formato almacenado es `enc:v1:<key-id>:<nonce>:<tag>:<ciphertext>` en base64url.

Las contraseñas siguen almacenándose como hashes Argon2id. Los códigos de respaldo MFA siguen hasheados y se consumen una sola vez. No se deben guardar números PAN ni CVV; el pago con tarjeta debe seguir usando tokenización del proveedor.

## Configuración

En producción, configura estas dos variables en el gestor de secretos del entorno antes del despliegue:

- `APP_DATA_ENCRYPTION_KEYS`: objeto JSON con `key-id` y claves de 32 bytes codificadas en base64url. Ejemplo de forma: `{"2026-11":"<clave-base64url>"}`.
- `APP_DATA_ENCRYPTION_ACTIVE_KEY_ID`: ID de la llave que cifra datos nuevos.
- `APP_DATA_ENCRYPTION_LEGACY_MODE`: `allow` durante la transición en desarrollo/staging; `strict` rechaza cualquier secreto en claro. Producción no inicia sin `strict`.

Genera la llave en un equipo confiable con `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`. Guarda el resultado directamente en el gestor de secretos. No la pongas en Git, `.env` compartidos, logs, respaldos de base de datos ni en la misma base de datos. Usa llaves distintas entre desarrollo, pruebas y producción. La aplicación valida el keyring al arrancar en producción y no inicia si falta, si una llave no mide 32 bytes o si no existe la llave activa.

Para desarrollo local, genera y configura un keyring propio antes de activar MFA o guardar credenciales de recargas; sin él, esas escrituras fallarán de forma cerrada. Las pruebas automatizadas fijan una llave de prueba pública en `test/setup.ts`; nunca la uses fuera de pruebas.

## Migración de datos existentes

Las columnas actuales ya son texto (`mfa_secret`, `api_key_encrypted`, `webhook_secret_encrypted`), por lo que no hace falta alterar el esquema. En la configuración de recargas, los clientes nuevos mandan `apiKey` y `webhookSecret`; la API cifra antes de persistir. Los nombres anteriores `apiKeyEncrypted` y `webhookSecretEncrypted` se aceptan temporalmente como alias de entrada, aunque históricamente el servidor esperaba ahí texto claro. El modo `allow` mantiene lectura legacy por compatibilidad y cifra oportunistamente los secretos cuando se usan. El modo `strict` rechaza plaintext y ciphertext con marcador/formato dañado; es obligatorio en producción. Migra el conjunto completo antes de activarlo.

El comando `crypto:migrate-secrets` recorre admin MFA, partner MFA, todos los usuarios MFA de cada tenant y credenciales de recarga (incluido webhook aunque no tenga consumidor actual). Re-cifra plaintext legacy y ciphertext cifrado con una llave anterior, valida los ciphertext existentes y produce conteos por categoría. Es idempotente y reanuda sin duplicar datos. Sin flags solo ejecuta dry-run; aplicar requiere `--apply` más la frase de confirmación exacta. El dry-run y el apply requieren conexión a la base objetivo y el keyring con las llaves que pueden aparecer en sus datos.

```sh
# En un runner controlado con DATABASE_URL_MASTER y keyring del entorno objetivo:
pnpm --filter @gaespos/api crypto:migrate-secrets -- --dry-run
pnpm --filter @gaespos/api crypto:migrate-secrets -- --apply --confirm=MIGRATE-ALL-RECOVERABLE-SECRETS
```

Revisa el dry-run, detén/actualiza cualquier instancia antigua que aún pueda escribir secretos en claro, ejecuta apply, y exige `remainingLegacy: 0` en todas las categorías. Si quedan conflictos o valores legacy, no actives `strict`; repite la inspección/migración. Después despliega todas las instancias con `APP_DATA_ENCRYPTION_LEGACY_MODE=strict`, confirma startup y prueba MFA + recargas en sandbox. La frase de confirmación previene una ejecución accidental, pero no sustituye comprobar que `DATABASE_URL_MASTER` apunta al entorno correcto. No ejecutes el apply directamente sobre producción sin ventana de mantenimiento y respaldo restaurable.

Mientras `allow` está habilitado, los textos legacy arbitrarios no se pueden distinguir matemáticamente de un valor corrupto a los que se les quitó todo marcador. El migrador detecta los formatos cifrados conocidos sin prefijo y aborta; la garantía final se obtiene con el conteo en cero y `strict`, que rechaza todo valor sin `enc:v1:`.

Antes de actualizar producción:

1. Crea y guarda la llave en un gestor de secretos y verifica un respaldo recuperable de la base.
2. Configura el keyring en cada instancia/worker que lee o escribe estos campos.
3. Despliega temporalmente con keyring y modo `allow`, asegurando que no queden instancias antiguas que escriban secretos sin cifrar.
4. Ejecuta dry-run y apply, incluido el escaneo de webhook, y confirma cero valores legacy.
5. Activa `strict` en todas las instancias.
6. Inicia sesión con TOTP en una cuenta de prueba/controlada y procesa una recarga sandbox para comprobar ambos sentidos. No uses credenciales reales en la prueba.
7. Confirma que los endpoints nunca devuelven valores secretos.

## Rotación y recuperación

Para rotar, agrega la llave nueva al mapa conservando todas las anteriores y cambia `APP_DATA_ENCRYPTION_ACTIVE_KEY_ID` al ID nuevo en todas las instancias. Ejecuta el migrador con `--apply` usando el keyring que contiene la llave vieja y la nueva; valida `remainingLegacy: 0` y que `rotated` quedó migrado. Mantén cada llave antigua hasta confirmar que ningún ciphertext usa su ID y que existe un respaldo restaurable con el keyring correspondiente.

En restauración, recupera conjuntamente la base de datos y el keyring con todos los IDs que cifraron datos incluidos en ese respaldo. Restaurar la base sin las llaves deja MFA y credenciales irrecuperables: será necesario restablecer el MFA y volver a registrar credenciales de proveedores. Mantén el respaldo del keyring separado y con controles de acceso equivalentes a los secretos de producción.

La llave de cifrado protege contra lectura de copias de la base de datos. No sustituye TLS entre servicios, cifrado en reposo del proveedor, control de acceso, rotación de secretos comprometidos, minimización de datos ni auditoría de acceso.
