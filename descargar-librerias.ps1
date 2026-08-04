# descargar-librerias.ps1
#
# Descarga las librerías que usa el sitio a la carpeta ./vendor, para que no
# dependa de CDNs externos y funcione aunque unpkg o jsdelivr se caigan.
#
# Uso (PowerShell, parado en la carpeta del proyecto):
#     .\descargar-librerias.ps1
#
# Si Windows bloquea la ejecución de scripts, corré esto una sola vez:
#     Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass

$ErrorActionPreference = 'Stop'
$base = $PSScriptRoot

# IMPORTANTE: estas versiones son las mismas que declara el import map de index.html.
# Si cambiás una acá, cambiala también allá.
$archivos = @(
    # three.js — three.module.js importa ./three.core.js, así que van juntos y en la misma carpeta
    @{ url = 'https://unpkg.com/three@0.180.0/build/three.module.js';                    destino = 'vendor\three\three.module.js' },
    @{ url = 'https://unpkg.com/three@0.180.0/build/three.core.js';                      destino = 'vendor\three\three.core.js' },
    @{ url = 'https://unpkg.com/three@0.180.0/examples/jsm/loaders/STLLoader.js';        destino = 'vendor\three\addons\loaders\STLLoader.js' },
    @{ url = 'https://unpkg.com/three@0.180.0/examples/jsm/controls/OrbitControls.js';   destino = 'vendor\three\addons\controls\OrbitControls.js' },
    @{ url = 'https://unpkg.com/three@0.180.0/examples/jsm/utils/BufferGeometryUtils.js';destino = 'vendor\three\addons\utils\BufferGeometryUtils.js' },

    # motor de corte booleano (CSG) y su acelerador de raycast
    @{ url = 'https://unpkg.com/three-mesh-bvh@0.9.14/build/index.module.js';            destino = 'vendor\three-mesh-bvh\index.module.js' },
    @{ url = 'https://unpkg.com/three-bvh-csg@0.0.18/build/index.module.js';             destino = 'vendor\three-bvh-csg\index.module.js' },

    # armado del .zip que hay adentro del .3mf
    @{ url = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';              destino = 'vendor\jszip\jszip.min.js' }
)

Write-Host "Descargando $($archivos.Count) archivos a .\vendor ...`n"

$fallaron = @()

foreach ($a in $archivos) {
    $destino = Join-Path $base $a.destino
    $carpeta = Split-Path $destino -Parent
    if (-not (Test-Path $carpeta)) { New-Item -ItemType Directory -Path $carpeta -Force | Out-Null }

    try {
        Invoke-WebRequest -Uri $a.url -OutFile $destino -UseBasicParsing
        $kb = [math]::Round((Get-Item $destino).Length / 1KB)

        # Un archivo de 0 KB, o una página de error HTML, significa descarga fallida.
        if ($kb -lt 1) { throw "el archivo quedó vacío" }
        $primeraLinea = (Get-Content $destino -TotalCount 1 -ErrorAction SilentlyContinue)
        if ($primeraLinea -match '^\s*<(!DOCTYPE|html)') { throw "se descargó una página HTML, no el script" }

        Write-Host ("  OK   {0,6} KB  {1}" -f $kb, $a.destino)
    }
    catch {
        Write-Host ("  FALLO           {0}" -f $a.destino) -ForegroundColor Red
        Write-Host ("                  {0}" -f $_.Exception.Message) -ForegroundColor Red
        $fallaron += $a.destino
    }
}

Write-Host ""
if ($fallaron.Count -eq 0) {
    Write-Host "Listo. El sitio ya no depende de CDNs externos." -ForegroundColor Green
    Write-Host "Levanta el servidor y abri la pagina con Ctrl+Shift+R."
} else {
    Write-Host "Fallaron $($fallaron.Count) descarga(s):" -ForegroundColor Red
    $fallaron | ForEach-Object { Write-Host "  - $_" }
    Write-Host ""
    Write-Host "Mientras tanto podes seguir usando la version por CDN:" -ForegroundColor Yellow
    Write-Host "  renombra index-cdn.html a index.html"
}
