# Hombre Lobo Online

Juego de fiesta estilo Mafia/Hombre Lobo en tiempo real: salas públicas o
privadas con código, enlace/QR de invitación, chat en vivo, **33 roles**,
bots con sospechas y app instalable (PWA) en iPhone, Android y PC.

Inspirado en [Hombre Lobo de Plato](https://platoapp.com/es/juegos/hombre-lobo).

## Cómo correrlo en local

1. Instala Node.js 18 o superior.
2. `npm install`
3. `npm start`
4. Abre `http://localhost:3000` en varias pestañas o dispositivos.

## Cómo jugar

1. Crea una sala (privada por defecto) o únete desde la lista de salas
   públicas en espera, con el código de 5 letras o con el enlace/QR.
2. El anfitrión puede hacer la sala pública, ponerle contraseña, elegir
   ritmo (rápida/normal/lenta), modo de partida y añadir bots.
3. Con 4+ jugadores (máximo 20) el anfitrión inicia. Cada jugador recibe su
   rol en privado, con carta tapada que se voltea al tocarla.
4. Fases: preparación → primera votación → noche → amanecer con resumen
   (**el rol del muerto se anuncia**) → debate → votación. En empate hay
   segunda ronda corta solo entre los empatados.
5. Gana el pueblo si elimina a todos los malos; los malos si igualan o
   superan a los buenos vivos (sin contar al Bufón). También pueden ganar
   en solitario el Bufón, el Flautista y el Lobo blanco, o los Amantes si
   quedan los dos últimos.
6. Si te desconectas o recargas, vuelves a tu sala, rol y fase con tu sesión
   guardada en el navegador (15 minutos de gracia). Quien llega con la
   partida en curso entra como espectador y pasa a jugador en la revancha.

### Modos de partida

Clásica (4-7, pocos especiales), Pueblo completo (8-12), Caos (13-20, todo
entra) y Personalizada (el anfitrión activa/desactiva roles, con validación
en servidor). La composición se ve en la sala antes de empezar —solo conteos,
sin asignaciones— y los equipos se arman parejos en **puntos de poder** por
rol, no solo en número. La noche se resuelve por fases: bloqueos →
protecciones/vínculos/marcas → investigaciones → muertes → efectos, con
cadenas de muerte completas también al linchar.

### Salas, contraseña y moderación (paquete 6)

- **Salas públicas opcionales**: si el anfitrión la marca pública, aparece en
  la lista de salas en espera (código, jugadores, modo, ritmo y si pide
  contraseña). Las privadas nunca aparecen, y una sala en partida tampoco.
- **Contraseña opcional**: se guarda solo su hash (scrypt con sal), nunca en
  claro ni en el cliente. Entrar la exige —también como espectador y desde
  el enlace/QR—; reconectar con tu sesión no la vuelve a pedir.
- **Moderación del anfitrión**: expulsar y silenciar (5 minutos desde la
  interfaz; el servidor admite 1/5/15/60 o hasta des-silenciar), validado en
  servidor y sin poder hacerlo sobre uno mismo. En el lobby el expulsado
  sale de la sala; **a mitad de partida el expulsado muere con su rol
  anunciado** (cadenas incluidas), pierde su sesión y no puede reconectar a
  esa partida. Expulsar al Bufón así no cuenta como su victoria.
- **Bots del pueblo**: nombres con oficio (Carmen la panadera, Tomás el
  herrero…) sin repetir en la sala y avatar generado localmente en el
  servidor (SVG, sin servicios externos). Votan y actúan con sospechas según
  información pública o la suya propia.
- **Historial**: al terminar se ve la línea de tiempo de la partida —noches,
  muertes con rol, votos por ronda y roles de todos— y queda guardada en tu
  navegador («Última partida») aunque haya revancha.
- **Perfil y logros**: estadísticas totales entre salas en tu navegador
  (partidas, victorias por bando y por rol, MVP) y logros simples (primera
  victoria, ganar como lobo/bufón/amante/flautista/lobo blanco, MVP ×3,
  10 partidas). Sin cuentas ni servidor.

### Persistencia ante reinicios (con su letra pequeña)

Las salas y partidas se guardan en `data/rooms.json` (ruta configurable con
`HL_DATA_FILE`) con escritura atómica; al arrancar se restauran con su fase,
roles, votos, intenciones nocturnas y temporizador reanudado. Los tokens de
reconexión y la contraseña se guardan solo hasheados. Las salas sin actividad
durante más de 24 h no resucitan.

**Letra pequeña real de Render free:** el disco es efímero entre despliegues.
Esto sobrevive a un reinicio del proceso en la misma máquina, pero un
redespliegue (subir código nuevo) puede borrar `data/rooms.json` y perder las
partidas en curso. Para persistencia total haría falta un disco persistente
de pago en Render o una base de datos externa (por ejemplo Postgres/Redis
gestionados); no es gratis de forma fiable y por eso no se promete.

## Los 33 roles

Buenos (24): Aldeano, Vidente, Doctor, Caballero, Princesa, Cazador,
Nigromante, Rey, Bufón, Licántropo, Alcalde, Asesino, Pregonero, Druida,
Místico, Ladrón, Cortesana, Bardo, Cupido, Niña pequeña, Cuervo, Flautista,
Anciano y Juez.

Malos (9): Hombre Lobo, Lobo Alfa, Vampiro, Bruja, Sirena, Cambiapieles,
Pesadilla, Chamán Lobo y Lobo blanco.

Vínculo: Amantes (los elige Cupido la primera noche; si Cupido no entra, el
vínculo puede aparecer al azar con 8+ jugadores). Las reglas completas de cada
rol están dentro del juego (📖 Reglas y roles).

## App instalable (PWA)

La misma web se instala como app: en iPhone, Safari → Compartir → «Añadir a
pantalla de inicio»; en Android/PC, botón «Instalar app» o el icono del
navegador. Icono de luna propio, pantalla completa y pantalla offline si no
hay conexión (la partida vive en el servidor, así que sin conexión no se
puede jugar). Necesita HTTPS, que Render ya da.

## Estructura

```
server/
  index.js        # Express + Socket.IO, fases, noche por fases, bots, moderación
  gameState.js    # Sala, modos, puntos de poder, composiciones, bots del pueblo
  persistence.js  # Guardado/restauración de salas en JSON atómico
  roles/          # Un archivo por rol (33) + registro central
client/
  index.html      # Lobby, sala, tablero, historial, moderación
  css/style.css   # Negro con luna, mesa circular, carta volteable
  js/main.js      # Cliente, narrador/sonidos, perfil/logros, PWA
  js/qrcode.js    # QR de invitación generado en el navegador (MIT)
  manifest.webmanifest, sw.js, offline.html, icons/
```

## Desplegar en Render

1. Conecta tu GitHub en [render.com](https://render.com).
2. Nuevo → Web Service (o Blueprint con `render.yaml`), rama `main`.
3. Build: `npm install`. Start: `npm start`. Plan Free.
4. En el plan Free el servicio se duerme tras ~15 minutos sin tráfico y tarda
   cerca de un minuto en reactivarse; al despertar restaura las salas del
   disco si el archivo sigue ahí (ver letra pequeña de persistencia).

## Notas de diseño

- El servidor valida todo: objetivos, votos, contraseña, moderación y
  composición. El cliente nunca recibe roles ajenos ni hashes.
- La información privada (rol, investigaciones, chats de manada/amantes) se
  emite solo al socket de quien corresponde.
- Sin cuentas: perfil, estadísticas, logros e historial viven en
  `localStorage` de cada navegador.
