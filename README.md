# EthraScrappy

Extensión Manifest V3 compatible con **Google Chrome, Brave y Opera GX** para extraer texto limpio desde tus pestañas abiertas, vincular cada página/novela a su carpeta en tu PC, continuar automáticamente la secuencia de capítulos (`188.md` o `capitulo_188.md`) y automatizar la paginación.

## Instalación

1. Instala dependencias y compila la extensión:
   ```bash
   npm install
   npm run build
   ```
2. Abre la página de extensiones de tu navegador:
   - **Chrome**: `chrome://extensions`
   - **Brave**: `brave://extensions`
   - **Opera GX**: `opera://extensions`
3. Activa **Modo de desarrollador** (*Developer mode*), haz clic en **Cargar descomprimida** (*Load unpacked*) y selecciona la carpeta `dist/`.

## Aviso importante si usas Brave

Brave desactiva por defecto la API `File System Access` (`showDirectoryPicker`), necesaria para escribir capítulos directamente dentro de las carpetas de tu PC sin abrir el diálogo de descarga en cada capítulo.

Para habilitarlo en Brave:
1. Abre `brave://flags/#file-system-access-api`
2. Cámbialo a **Enabled**
3. Reinicia Brave

*(En Google Chrome y Opera GX ya viene activo por defecto.)*

## Flujo de uso

1. Abre la página de la novela/sitio (ej. `page.kakao.com/content/...`) y abre el popup de **EthraScrappy**.
2. Si es una página nueva, pulsa **Elegir carpeta existente ↗** (para vincular una carpeta de tu PC y detectar automáticamente si usa `N.md` o `capitulo_N.md` y el último número) o **Crear (Cap 1)**.
3. Pulsa **Scrapear Pestaña Actual** o **Iniciar Auto-Paginación** para extraer los capítulos en secuencia directa dentro de la carpeta asignada.
