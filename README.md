# Cortador de STL

Web que permite subir un archivo STL, indicar el tamaño de la cama de una impresora 3D,
y corta el modelo en una grilla de piezas que entran en la cama. Opcionalmente agrega
espigas/agujeros cilíndricos en los cortes internos para que las piezas encastren al
reensamblar (igual que el conector "Plug" de PrusaSlicer).

Es un sitio **100% estático**, sin paso de build. No hace falta `npm install` ni
compilar nada.

## Antes de nada: bajar las librerías

El sitio usa `three.js`, `three-mesh-bvh`, `three-bvh-csg` y `jszip`. Están servidas
desde la carpeta `vendor/`, que **no viene incluida** — hay que generarla una vez:

```powershell
.\descargar-librerias.ps1
```

Si Windows bloquea la ejecución de scripts, corré antes (una sola vez, solo afecta a
esa terminal):

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
```

Tener las librerías localmente hace que el sitio sea autocontenido: no depende de que
unpkg o jsdelivr estén disponibles. Si preferís cargarlas desde CDN (o alguna descarga
falla), usá `index-cdn.html`: guardá el `index.html` actual y renombrá ese a `index.html`.

## Probarlo localmente

Los navegadores no dejan cargar módulos JS (`<script type="module">`) desde `file://`,
así que hay que servir la carpeta con un servidor local. Cualquiera de estos sirve:

```bash
# Python (ya viene instalado en Mac/Linux, y en Windows si tenés Python)
python3 -m http.server 8080

# Node (si tenés Node instalado)
npx serve .
```

Después abrí `http://localhost:8080` en el navegador.

## Alojarlo en un hosting

Es un sitio estático: los planes gratuitos alcanzan de sobra, no hace falta contratar
hosting. **Importante**: subí también la carpeta `vendor/` (corré antes el script de
descarga), porque el `index.html` la necesita.

- **GitHub Pages**: subí el contenido de esta carpeta a un repo (con `index.html` en la
  raíz) → Settings → Pages → Source: *Deploy from a branch*, rama `main`, carpeta `/ (root)`.
  Queda en `https://USUARIO.github.io/REPO/`.
- **Netlify**: arrastrá la carpeta a [app.netlify.com/drop](https://app.netlify.com/drop),
  o conectá el repo y dejá el "publish directory" en la raíz.
- **Vercel / Cloudflare Pages**: importá el repo, framework "Other", sin build command.

No hay build command ni variables de entorno que configurar.

### Nota sobre `.gitignore`

Si usás un `.gitignore` genérico de Node, fijate que **no** excluya `vendor/`. Sin esa
carpeta el sitio publicado no va a levantar.

## Cómo funciona

1. **Carga**: `STLLoader` (de three.js) parsea el archivo, se sueldan vértices duplicados
   (`mergeVertices`) para que la malla sea lo más "watertight" posible.
2. **Grilla de corte**: se compara el tamaño del modelo contra el volumen imprimible
   (cama menos el margen de seguridad) en cada eje, y se calcula cuántas piezas hacen
   falta por eje (`Math.ceil`).
3. **Corte**: cada celda de la grilla se obtiene con una intersección booleana (CSG,
   vía `three-bvh-csg`) entre el modelo y una caja del tamaño de esa celda.
4. **Fusión de fragmentos**: como la grilla divide el *bounding box* y el modelo no
   lo llena (pensá en una pieza en codo), hay celdas que capturan solo una lengüeta
   fina. Esas se fusionan automáticamente con la pieza vecina más grande, siempre
   que el resultado siga entrando en la cama. Nada se descarta: el material del
   modelo se conserva íntegro.
4. **Conectores** (opcional): en cada cara de corte interna se generan candidatos a
   espiga en una grilla 2D. Para cada candidato se verifican 7 puntos por raycast
   (las dos puntas del cilindro y cuatro puntos radiales), y solo se acepta si **todos**
   caen dentro del sólido original — así ninguna espiga queda sobresaliendo por una
   pared inclinada. Después, todas las espigas de una misma pieza se fusionan en una
   sola geometría y se aplican con **una única** operación booleana por pieza (una
   unión para las espigas, una resta para los agujeros). Esto es importante: encadenar
   una operación CSG por conector degrada la malla progresivamente y termina generando
   caras rotas en el STL.
5. **Acomodado en camas**: las piezas se distribuyen sobre una o más camas del tamaño
   elegido con *shelf packing* (ordena por profundidad y las apoya en estantes),
   rotando 90° las que solo entran así.
6. **Exportación**: se genera un único proyecto `.3mf` multi-cama, compatible con
   Bambu Studio y Orca Slicer, con cada pieza ya ubicada en su cama.

## Sobre el .3mf multi-cama

Un `.3mf` es un ZIP con XML adentro. El 3MF estándar guarda solo geometría; Bambu y
Orca lo extienden con `Metadata/model_settings.config`, donde se declara qué objeto
va en qué cama. Las camas no son archivos separados: conviven en un mismo espacio de
coordenadas, ordenadas en una grilla:

- `cols = round(sqrt(n))` (con +1 si la raíz quedó por encima del redondeo)
- `stride = tamaño de cama × 1.2` (el gap interno de BambuStudio es 1/5)
- origen de la cama `i` = `(col × strideX, -row × strideY)` — columnas hacia +X, filas hacia −Y

El archivo **no** incluye `project_settings.config`, es decir, no impone un perfil de
impresión: se abre con el perfil que tengas seleccionado en tu slicer. Eso es a
propósito, porque el tamaño de cama lo elegís vos en la web y no tiene por qué
coincidir con un perfil concreto.

## Ajustar los planos de corte

Por defecto los planos caen equidistantes. Si uno cae mal (deja una pieza muy fina o
parte un detalle importante), en **Ajustar planos de corte** hay un slider por plano
que lo corre hasta ±40% del ancho de una rebanada. Ese tope no es arbitrario: garantiza
que dos planos vecinos nunca se crucen ni se toquen.

Los planos se dibujan sobre el modelo en naranja y **se pueden arrastrar directamente
con el mouse**: al hacer clic sobre uno, el movimiento del puntero se proyecta sobre
la normal del plano (se resuelve el punto de la recta de corte más cercano al rayo de
la cámara). El slider correspondiente se actualiza solo. No se ejecuta CSG mientras se
arrastra, así que la respuesta es instantánea.

También se puede **inclinar toda la grilla** a cualquier ángulo con los sliders de
grados. Internamente eso rota el modelo, corta alineado a los ejes y devuelve las
piezas al sistema original aplicando el cuaternión inverso — geométricamente
equivalente a inclinar los planos, pero sin tocar el motor de corte. Sirve cuando el
corte natural de la pieza no es paralelo a ningún eje (una pieza en codo, por ejemplo).

## Limitaciones a tener en cuenta

- Los conectores son **espigas cilíndricas rectas**, no un dovetail deslizante real
  (para insertarse perpendicular al corte, como en PrusaSlicer). Alinean bien y dan un
  ajuste a presión, pero para que la unión quede firme conviene pegar con cianoacrilato.
- El algoritmo de "¿el punto cae dentro del modelo?" usa raycast con conteo de
  cruces, que asume una malla cerrada. Si el STL de origen tiene huecos o caras
  invertidas, alguna espiga puede colocarse en un lugar no ideal — conviene revisar
  el preview 3D antes de imprimir.
- Si el STL de origen no es watertight, el corte booleano puede producir caras rotas.
  En ese caso, reparar la malla primero (Meshmixer, Blender con 3D-Print Toolbox, o
  el "reparar" de Bambu Studio / Windows 3D Builder) y volver a cortar.
- Modelos muy grandes o con mallas muy densas pueden tardar bastante en cortar (todo
  corre en el navegador, un solo hilo). Si tarda demasiado, probá con menos espigas
  (aumentar "Separación") o desactivarlas para el primer corte de prueba.
- El STL debe ser una malla razonablemente cerrada/manifold (como cualquier modelo
  pensado para imprimir). Mallas muy rotas pueden dar resultados de corte imperfectos.
