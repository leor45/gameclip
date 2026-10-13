import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CAPTURE_SETTINGS,
  HOT_SETTING_KEYS,
  PIPELINE_SETTING_KEYS,
  settingsChanged,
} from '@shared/capture';
import type { EffectiveCapture } from '../capture/obs';
import {
  DESKTOP_AUDIO_SETTINGS,
  ObsCapture,
  appTrackName,
  audioTrackLayout,
  buildOutputs,
  buildMatchOutput,
  MATCH_FILE_FORMAT,
  MATCH_SIGNAL_TYPE,
  computePipelineSizes,
  effectiveCapture,
  encoderFamily,
  encoderRateControlSettings,
  faderDeflection,
  gameCaptureSettings,
  monitorCaptureSettings,
  resolveGameWindow,
  resolveMonitorId,
} from '../capture/obs';

// Items reales de la propiedad `monitor_id` en la máquina del bug (probe 2026-07-11).
const REAL_ITEMS = [
  { name: 'Auto', value: 'Auto' },
  {
    name: 'ASUS VG24VQE: 1080x1920 @ -1080,-208',
    value: '\\\\?\\DISPLAY#AUS2406#5&1584ecd8&7&UID4357#{e6f07b5f}',
  },
  {
    name: 'MO27Q28G: 2560x1440 @ 0,0 (Monitor principal)',
    value: '\\\\?\\DISPLAY#GBT273C#5&1584ecd8&7&UID4353#{e6f07b5f}',
  },
];

describe('resolveMonitorId', () => {
  it('regresión: elige el display por tamaño+posición (el bug grababa el monitor equivocado)', () => {
    // El owner eligió el display de Electron índice 1 (MO27Q28G); con la key legacy
    // `monitor` libobs capturaba el ASUS vertical. El id resuelto debe ser el del MO27Q28G.
    expect(resolveMonitorId(REAL_ITEMS, { width: 2560, height: 1440, x: 0, y: 0 })).toBe(
      '\\\\?\\DISPLAY#GBT273C#5&1584ecd8&7&UID4353#{e6f07b5f}',
    );
    expect(resolveMonitorId(REAL_ITEMS, { width: 1080, height: 1920, x: -1080, y: -208 })).toBe(
      '\\\\?\\DISPLAY#AUS2406#5&1584ecd8&7&UID4357#{e6f07b5f}',
    );
  });

  it('sin match exacto, la posición sola decide (tamaño reportado con DPI raro)', () => {
    expect(resolveMonitorId(REAL_ITEMS, { width: 1728, height: 3072, x: -1080, y: -208 })).toBe(
      '\\\\?\\DISPLAY#AUS2406#5&1584ecd8&7&UID4357#{e6f07b5f}',
    );
  });

  it('sin match de posición, el tamaño decide solo si es inequívoco', () => {
    expect(resolveMonitorId(REAL_ITEMS, { width: 2560, height: 1440, x: 999, y: 999 })).toBe(
      '\\\\?\\DISPLAY#GBT273C#5&1584ecd8&7&UID4353#{e6f07b5f}',
    );
    // Dos monitores idénticos en posiciones que no cuadran: ambiguo → Auto.
    const gemelos = [
      { name: 'X: 1920x1080 @ 0,0', value: 'id-a' },
      { name: 'X: 1920x1080 @ 1920,0', value: 'id-b' },
    ];
    expect(resolveMonitorId(gemelos, { width: 1920, height: 1080, x: 5000, y: 0 })).toBe('Auto');
  });

  it('sin items o con nombres no parseables cae a Auto (nunca peor que hoy)', () => {
    expect(resolveMonitorId([], { width: 2560, height: 1440, x: 0, y: 0 })).toBe('Auto');
    expect(
      resolveMonitorId([{ name: 'Auto', value: 'Auto' }, { name: 'monitor raro', value: 'id-x' }], {
        width: 2560,
        height: 1440,
        x: 0,
        y: 0,
      }),
    ).toBe('Auto');
  });
});

describe('monitorCaptureSettings', () => {
  it('regresión: método WGC siempre y sin la key legacy `monitor`', () => {
    // DXGI entrega frames negros sin error en setups modernos (HAGS); y la key `monitor`
    // indexa con la enumeración de libobs (≠ Electron) — el monitor va por monitor_id.
    const s = monitorCaptureSettings(DEFAULT_CAPTURE_SETTINGS);
    expect(s).toMatchObject({ method: 2 });
    expect(s).not.toHaveProperty('monitor');
  });

  it('respeta el ajuste de cursor', () => {
    expect(
      monitorCaptureSettings({ ...DEFAULT_CAPTURE_SETTINGS, showMouseCursor: true }),
    ).toMatchObject({ capture_cursor: true });
  });

  it('regresión (bleed de audio): la fuente de vídeo NO captura audio (capture_audio false)', () => {
    // El monitor_capture WGC trae capture_audio activo; sin apagarlo, su audio va a TODAS las
    // pistas (audioMixers default = 0x3F) a volumen completo y se cuela en cada pista de rol.
    expect(monitorCaptureSettings(DEFAULT_CAPTURE_SETTINGS)).toMatchObject({ capture_audio: false });
  });
});

describe('DESKTOP_AUDIO_SETTINGS', () => {
  it('regresión: el loopback de escritorio usa el reloj del OS (use_device_timing false)', () => {
    // Con el reloj del dispositivo, las salidas HDMI/DP en reposo acumulan lag y libobs
    // descarta TODO el audio ("audio is lagging ... at max audio buffering").
    expect(DESKTOP_AUDIO_SETTINGS).toMatchObject({ use_device_timing: false });
  });
});

// Fake mínimo de osn para auditar cómo buildAudioSources configura las fuentes de audio.
function fakeOsnAudio(micDevices: { name: string; value: string }[] = []) {
  const volumeSets: { name: string; value: number }[] = [];
  const faders: { attachedTo: string | null; deflection: number }[] = [];
  /** Fuentes creadas, con los settings que recibió InputFactory.create (p. ej. el device_id del mic). */
  const creados: { name: string; settings: Record<string, unknown> | undefined }[] = [];
  const makeInput = (name: string) => {
    // La fuente temporal de enumeración expone la propiedad-lista `device_id` con los micros dados.
    const deviceList =
      name === 'gameclip-enum-mic' && micDevices.length > 0
        ? { name: 'device_id', details: { items: micDevices }, next: () => null }
        : null;
    const input = {
      name,
      muted: false,
      audioMixers: 0,
      release() {},
      update() {},
      addFilter() {},
      removeFilter() {},
      properties: {
        first: () => null,
        get: (prop: string) => (prop === 'device_id' ? deviceList : null),
        count: () => 0,
      },
    };
    // El setter volume de osn está roto (silencia la fuente): el fake lo registra para
    // poder afirmar que NADIE lo llama.
    Object.defineProperty(input, 'volume', {
      set(value: number) {
        volumeSets.push({ name, value });
      },
      get: () => 1,
    });
    return input;
  };
  const osn = {
    InputFactory: {
      create: (_id: string, name: string, settings?: Record<string, unknown>) => {
        creados.push({ name, settings });
        return makeInput(name);
      },
    },
    FilterFactory: { create: () => ({ release() {} }) },
    AudioTrackFactory: {
      create: () => ({ bitrate: 160, name: '' }),
      setAtIndex: () => {},
    },
    FaderFactory: {
      create: () => {
        const fader = {
          attachedTo: null as string | null,
          deflection: 0,
          attach(input: { name: string }) {
            this.attachedTo = input.name;
          },
          detach() {},
          destroy() {},
        };
        faders.push(fader);
        return fader;
      },
    },
  };
  return { osn, volumeSets, faders, creados };
}

describe('micrófono guardado que ya no existe (auditoría B: BUG-9)', () => {
  const micDe = (creados: { name: string; settings: Record<string, unknown> | undefined }[]) =>
    creados.find((c) => c.name === 'gameclip-mic')?.settings?.device_id;

  it('regresión: con un id huérfano y dispositivos enumerados, libobs recibe el micro por defecto', () => {
    const { osn, creados } = fakeOsnAudio([
      { name: 'NVIDIA Broadcast', value: '{0.0.1}.{aaa}' },
      { name: 'MC20', value: '{0.0.1}.{bbb}' },
    ]);
    const capture = new ObsCapture() as unknown as BuildAudioSources;
    const settings = { ...DEFAULT_CAPTURE_SETTINGS, micDeviceId: '{0.0.1}.{c125ff3b-fantasma}' };

    capture.buildAudioSources(osn, settings, effectiveCapture(settings, false), null, () => {});

    // Antes: device_id = el id fantasma → wasapi_input_capture esperando a un dispositivo que no
    // existe → pista de micrófono muda en todos los clips (reproducido en la máquina del owner).
    expect(micDe(creados)).toBe('default');
  });

  it('con el id presente en la enumeración se respeta', () => {
    const { osn, creados } = fakeOsnAudio([{ name: 'MC20', value: '{0.0.1}.{bbb}' }]);
    const capture = new ObsCapture() as unknown as BuildAudioSources;
    const settings = { ...DEFAULT_CAPTURE_SETTINGS, micDeviceId: '{0.0.1}.{bbb}' };

    capture.buildAudioSources(osn, settings, effectiveCapture(settings, false), null, () => {});

    expect(micDe(creados)).toBe('{0.0.1}.{bbb}');
  });

  it('si osn no enumera ningún dispositivo real, el id guardado no se degrada a ciegas', () => {
    const { osn, creados } = fakeOsnAudio();
    const capture = new ObsCapture() as unknown as BuildAudioSources;
    const settings = { ...DEFAULT_CAPTURE_SETTINGS, micDeviceId: '{0.0.1}.{bbb}' };

    capture.buildAudioSources(osn, settings, effectiveCapture(settings, false), null, () => {});

    expect(micDe(creados)).toBe('{0.0.1}.{bbb}');
  });
});

type BuildAudioSources = {
  buildAudioSources(
    osn: unknown,
    settings: unknown,
    eff: EffectiveCapture,
    gameExecutable: string | null,
    setSource: (src: unknown) => void,
  ): number;
};

describe('volumen por fader', () => {
  it('regresión: buildAudioSources nunca usa el setter volume (silencia la fuente) y ata un fader por fuente', () => {
    const { osn, volumeSets, faders } = fakeOsnAudio();
    const capture = new ObsCapture() as unknown as BuildAudioSources;
    const settings = { ...DEFAULT_CAPTURE_SETTINGS, separateAudioTracks: false };
    const mask = capture.buildAudioSources(
      osn,
      settings,
      effectiveCapture(settings, false),
      null,
      () => {},
    );
    // El bug: volume=1 (y cualquier valor) deja la fuente wasapi en silencio digital.
    expect(volumeSets).toEqual([]);
    // Volumen 100 % → deflection 1 (0 dB), un fader por fuente (mic + escritorio).
    expect(faders.map((f) => [f.attachedTo, f.deflection])).toEqual([
      ['gameclip-mic', 1],
      ['gameclip-audio', 1],
    ]);
    expect(mask).toBe(0b001);
  });

  it('faderDeflection clampa 0..100 → 0..1 y cae a 1 con valores no finitos', () => {
    expect(faderDeflection(100)).toBe(1);
    expect(faderDeflection(80)).toBe(0.8);
    expect(faderDeflection(0)).toBe(0);
    expect(faderDeflection(250)).toBe(1);
    expect(faderDeflection(Number.NaN)).toBe(1);
  });
});

describe('effectiveCapture (perfil → vídeo y audio)', () => {
  // Config del usuario que reproduce el bug: audio por aplicación + pistas separadas.
  const porApps = {
    ...DEFAULT_CAPTURE_SETTINGS,
    audioMode: 'apps' as const,
    separateAudioTracks: true,
    audioApps: [{ executable: 'Discord.exe', volume: 100, enabled: true }],
  };

  it('escritorio sin juego: captura TODO el audio del PC aunque el modo sea por apps', () => {
    expect(effectiveCapture(porApps, false)).toEqual({
      profile: 'desktop',
      video: 'monitor',
      audioMode: 'desktop', // ni apps ni pistas por rol: el troceado es cosa del juego
      separateTracks: false, // desktopAudioTracks: 'mixed' (default)
    });
  });

  it("escritorio con desktopAudioTracks 'separate': PC y micro en pistas separadas", () => {
    const eff = effectiveCapture({ ...porApps, desktopAudioTracks: 'separate' }, false);
    expect(eff).toMatchObject({ profile: 'desktop', audioMode: 'desktop', separateTracks: true });
    // Layout por rol: mezcla + PC aislado + micro aislado, editable como un clip de juego.
    const layout = audioTrackLayout(eff.audioMode, eff.separateTracks, []);
    expect(layout.tracks).toEqual([
      { index: 1, name: 'default' },
      { index: 2, name: 'pc' },
      { index: 3, name: 'mic' },
    ]);
    expect(layout.named).toBe(true);
  });

  it('con juego y auto-switch: solo el juego, y el audio vuelve a los ajustes del usuario', () => {
    expect(effectiveCapture(porApps, true)).toEqual({
      profile: 'game',
      video: 'game',
      audioMode: 'apps',
      separateTracks: true,
    });
  });

  it('con juego pero sin auto-switch: se sigue grabando el escritorio', () => {
    const eff = effectiveCapture({ ...porApps, desktopAutoSwitchToGame: false }, true);
    expect(eff).toMatchObject({ profile: 'desktop', video: 'monitor', audioMode: 'desktop' });
  });

  it('sin grabación de escritorio: con juego captura el juego; sin juego, nada', () => {
    const soloJuego = { ...porApps, desktopRecordingEnabled: false };
    expect(effectiveCapture(soloJuego, true)).toMatchObject({ profile: 'game', video: 'game' });
    expect(effectiveCapture(soloJuego, false)).toMatchObject({ profile: 'none', video: 'none' });
  });

  it("sin grabación de escritorio, el auto-switch da igual: el juego manda", () => {
    const eff = effectiveCapture(
      { ...porApps, desktopRecordingEnabled: false, desktopAutoSwitchToGame: false },
      true,
    );
    expect(eff.profile).toBe('game');
  });
});

// Items reales de la propiedad `window` del game_capture en la máquina del bug (sonda 2026-07-12,
// con Marvel's Spider-Man: Miles Morales corriendo). libobs escapa los ':' del título como '#3A'.
const REAL_WINDOWS = [
  { name: '', value: '' },
  { name: 'Buscar', value: 'Buscar:Windows.UI.Core.CoreWindow:SearchHost.exe' },
  {
    name: "[MilesMorales.exe]: Marvel's Spider-Man: Miles Morales",
    value: "Marvel's Spider-Man#3A Miles Morales v4.630.0.0:GameNxApp:MilesMorales.exe",
  },
  {
    name: '[Code.exe]: Visual Studio Code',
    value: 'gameclip - Visual Studio Code:Chrome_WidgetWin_1:Code.exe',
  },
];

describe('resolveGameWindow', () => {
  it('regresión (clip negro): devuelve la cadena COMPLETA de libobs, nunca la forma ::exe', () => {
    // El bug de la v0.2.0: se apuntaba con '::MilesMorales.exe', que las fuentes de VÍDEO de libobs
    // no matchean (solo vale para el audio por proceso) → el game capture no enganchaba → negro.
    expect(resolveGameWindow(REAL_WINDOWS, 'MilesMorales.exe')).toBe(
      "Marvel's Spider-Man#3A Miles Morales v4.630.0.0:GameNxApp:MilesMorales.exe",
    );
  });

  it('matchea el ejecutable sin importar mayúsculas y solo por el campo exe', () => {
    expect(resolveGameWindow(REAL_WINDOWS, 'milesmorales.exe')).toContain('GameNxApp');
    expect(resolveGameWindow(REAL_WINDOWS, 'code.exe')).toContain('Chrome_WidgetWin_1');
  });

  it('sin ejecutable, o si libobs no ve la ventana, no hay cadena que apuntar', () => {
    expect(resolveGameWindow(REAL_WINDOWS, null)).toBeNull();
    expect(resolveGameWindow(REAL_WINDOWS, 'valorant.exe')).toBeNull();
    expect(resolveGameWindow([], 'cs2.exe')).toBeNull();
  });
});

describe('gameCaptureSettings', () => {
  const ventana = "Marvel's Spider-Man#3A Miles Morales v4.630.0.0:GameNxApp:MilesMorales.exe";

  it('con la ventana resuelta usa modo window con la cadena completa', () => {
    expect(gameCaptureSettings(DEFAULT_CAPTURE_SETTINGS, ventana)).toMatchObject({
      capture_mode: 'window',
      window: ventana,
      priority: 2,
    });
  });

  it('regresión: nunca emite la forma abreviada ::exe (no matchea, clip negro)', () => {
    const s = gameCaptureSettings(DEFAULT_CAPTURE_SETTINGS, ventana);
    expect(String(s.window)).not.toMatch(/^::/);
  });

  it('sin ventana cae a any_fullscreen (mejor eso que apuntar a una ventana inexistente)', () => {
    const s = gameCaptureSettings(DEFAULT_CAPTURE_SETTINGS, null);
    expect(s.capture_mode).toBe('any_fullscreen');
    expect(s.window).toBeUndefined();
  });

  it('regresión (bleed de audio): la fuente de vídeo NO captura audio (capture_audio false)', () => {
    // game_capture trae capture_audio activo; sin apagarlo, su audio va a TODAS las pistas
    // (audioMixers default) sin fader, duplicando el juego y colándose en mic/discord/etc.
    // Debe ser false tanto con ventana resuelta como en el fallback any_fullscreen.
    expect(gameCaptureSettings(DEFAULT_CAPTURE_SETTINGS, ventana)).toMatchObject({
      capture_audio: false,
    });
    expect(gameCaptureSettings(DEFAULT_CAPTURE_SETTINGS, null)).toMatchObject({
      capture_audio: false,
    });
  });

  it('respeta HDR y captura experimental', () => {
    const s = gameCaptureSettings(
      { ...DEFAULT_CAPTURE_SETTINGS, hdrCompatibility: true, experimentalCapture: true },
      ventana,
    );
    expect(s).toMatchObject({ rgb10a2_space: '2100pq', capture_overlays: true });
  });
});

describe('appTrackName', () => {
  it('quita la ruta y la extensión .exe, respetando el nombre', () => {
    expect(appTrackName('Discord.exe')).toBe('Discord');
    expect(appTrackName('opera.exe')).toBe('opera');
    expect(appTrackName('C:\\Program Files\\Foo\\Bar.EXE')).toBe('Bar');
    expect(appTrackName('sin-extension')).toBe('sin-extension');
  });
});

describe('audioTrackLayout', () => {
  it('modo apps + separadas: T1 default, T2 game, T3 mic, T4+ apps en orden', () => {
    const layout = audioTrackLayout('apps', true, ['Discord.exe', 'opera.exe']);
    // Cada fuente OR el bit de la pista 1 (mezcla) + su pista de rol.
    expect(layout.gameMask).toBe(0b000011); // T1 + T2
    expect(layout.micMask).toBe(0b000101); // T1 + T3
    expect(layout.appMasks).toEqual([0b001001, 0b010001]); // T1+T4, T1+T5
    expect(layout.tracks).toEqual([
      { index: 1, name: 'default' },
      { index: 2, name: 'game' },
      { index: 3, name: 'mic' },
      { index: 4, name: 'Discord' },
      { index: 5, name: 'opera' },
    ]);
    expect(layout.mixer).toBe(0b011111); // OR de las 5 pistas
    expect(layout.named).toBe(true);
  });

  it('reserva T2/T3 aunque no haya apps activas (slots fijos)', () => {
    const layout = audioTrackLayout('apps', true, []);
    expect(layout.tracks).toEqual([
      { index: 1, name: 'default' },
      { index: 2, name: 'game' },
      { index: 3, name: 'mic' },
    ]);
    expect(layout.mixer).toBe(0b000111);
  });

  it('toda máscara incluye el bit de la pista 1 (la mezcla nunca se rompe)', () => {
    const layout = audioTrackLayout('apps', true, ['a.exe', 'b.exe', 'c.exe']);
    expect(layout.gameMask & 0b1).toBe(0b1);
    expect(layout.micMask & 0b1).toBe(0b1);
    for (const m of layout.appMasks) expect(m & 0b1).toBe(0b1);
    // Tope de 3 pistas de app: no se asignan más de 3 aunque lleguen más.
    expect(layout.appMasks).toHaveLength(3);
    expect(layout.mixer).toBe(0b111111); // las 6 pistas
  });

  it('modo desktop + separadas: layout por rol (T1 mezcla, T2 pc, T3 mic) y nombres', () => {
    const layout = audioTrackLayout('desktop', true, []);
    // El audio del PC va AISLADO en T2, no solo dentro de la mezcla: si no, el editor no puede
    // rehacer la mezcla (hasRoleTracks pide fuentes nombradas detrás de la pista 1).
    expect(layout.desktopMask).toBe(0b011); // T1 + T2
    expect(layout.micMask).toBe(0b101); // T1 + T3
    expect(layout.tracks).toEqual([
      { index: 1, name: 'default' },
      { index: 2, name: 'pc' },
      { index: 3, name: 'mic' },
    ]);
    expect(layout.mixer).toBe(0b111);
    expect(layout.named).toBe(true); // dispara el remux de nombres → editable como los de juego
  });

  it('sin pistas separadas: todo a la pista 1 en cualquier modo (regresión)', () => {
    for (const mode of ['desktop', 'apps'] as const) {
      const layout = audioTrackLayout(mode, false, ['a.exe']);
      expect(layout.desktopMask).toBe(0b001);
      expect(layout.micMask).toBe(0b001);
      expect(layout.gameMask).toBe(0b001);
      expect(layout.appMasks).toEqual([0b001]);
      expect(layout.mixer).toBe(0b001);
      expect(layout.named).toBe(false);
    }
  });
});

describe('encoderFamily', () => {
  it('clasifica los ids de encoder por familia', () => {
    expect(encoderFamily('obs_x264')).toBe('x264');
    expect(encoderFamily('obs_qsv11_v2')).toBe('qsv');
    expect(encoderFamily('h264_texture_amf')).toBe('amf');
    expect(encoderFamily('jim_nvenc')).toBe('nvenc');
    expect(encoderFamily('obs_nvenc_h264_tex')).toBe('nvenc');
  });
});

describe('encoderRateControlSettings', () => {
  it('con bitrate manual usa CBR en kbps (misma key en x264 y HW)', () => {
    expect(encoderRateControlSettings('obs_x264', 'high', 25)).toEqual({
      rate_control: 'CBR',
      bitrate: 25000,
    });
    expect(encoderRateControlSettings('jim_nvenc', 'lossless', 50)).toEqual({
      rate_control: 'CBR',
      bitrate: 50000,
    });
  });

  it('x264 en automático usa CRF (23/18/0)', () => {
    expect(encoderRateControlSettings('obs_x264', 'high', 0)).toEqual({
      rate_control: 'CRF',
      crf: 23,
    });
    expect(encoderRateControlSettings('obs_x264', 'higher', 0)).toEqual({
      rate_control: 'CRF',
      crf: 18,
    });
    expect(encoderRateControlSettings('obs_x264', 'lossless', 0)).toEqual({
      rate_control: 'CRF',
      crf: 0,
    });
  });

  it('encoders HW en automático usan CQP (23/20 y QP 0 para sin pérdida)', () => {
    expect(encoderRateControlSettings('jim_nvenc', 'high', 0)).toEqual({
      rate_control: 'CQP',
      cqp: 23,
    });
    expect(encoderRateControlSettings('h264_texture_amf', 'higher', 0)).toEqual({
      rate_control: 'CQP',
      cqp: 20,
    });
    // 'Sin pérdida' debe serlo también en HW: QP 0, no un CQP intermedio lossy.
    expect(encoderRateControlSettings('obs_qsv11_v2', 'lossless', 0)).toEqual({
      rate_control: 'CQP',
      cqp: 0,
    });
  });
});

describe('computePipelineSizes', () => {
  const screen = { width: 2560, height: 1440 };

  it("'game' native: lienzo y salida = monitor", () => {
    expect(computePipelineSizes('native', 'game', screen)).toEqual({
      baseWidth: 2560,
      baseHeight: 1440,
      outputWidth: 2560,
      outputHeight: 1440,
      boundsType: null,
    });
  });

  it("'game' 1080p: salida escalada manteniendo el ratio del monitor", () => {
    expect(computePipelineSizes('1080p', 'game', screen)).toEqual({
      baseWidth: 2560,
      baseHeight: 1440,
      outputWidth: 1920,
      outputHeight: 1080,
      boundsType: null,
    });
  });

  it("'game' 1080p en un monitor 1080p: no reescala (no ampliar)", () => {
    expect(computePipelineSizes('1080p', 'game', { width: 1920, height: 1080 })).toEqual({
      baseWidth: 1920,
      baseHeight: 1080,
      outputWidth: 1920,
      outputHeight: 1080,
      boundsType: null,
    });
  });

  it("'stretch169': lienzo = monitor, salida 16:9 (libobs estira)", () => {
    const uw = { width: 3440, height: 1440 };
    expect(computePipelineSizes('native', 'stretch169', uw)).toEqual({
      baseWidth: 3440,
      baseHeight: 1440,
      outputWidth: 2560, // 1440*16/9
      outputHeight: 1440,
      boundsType: null,
    });
  });

  it("'bars169': lienzo 16:9 y bounds SCALE_INNER (barras)", () => {
    const uw = { width: 3440, height: 1440 };
    expect(computePipelineSizes('native', 'bars169', uw)).toEqual({
      baseWidth: 2560, // 1440*16/9
      baseHeight: 1440,
      outputWidth: 2560,
      outputHeight: 1440,
      boundsType: 'inner',
    });
  });

  it("'crop169' 1080p: lienzo 16:9 (alto del monitor) y bounds SCALE_OUTER (recorte)", () => {
    const uw = { width: 3440, height: 1440 };
    expect(computePipelineSizes('1080p', 'crop169', uw)).toEqual({
      baseWidth: 2560, // lienzo a la altura del monitor
      baseHeight: 1440,
      outputWidth: 1920, // salida 1080p 16:9
      outputHeight: 1080,
      boundsType: 'outer',
    });
  });
});

/**
 * osn falso para `buildOutputs`: cada factoría devuelve objetos planos que registran qué encoder
 * se creó con qué nombre y ajustes, y las salidas guardan las propiedades tal cual se asignan.
 */
function fakeOsnOutputs() {
  const encoders: { id: string; name: string; settings: unknown }[] = [];
  const recordings: Record<string, unknown>[] = [];
  return {
    encoders,
    recordings,
    osn: {
      VideoEncoderFactory: {
        types: () => [] as string[],
        create: (id: string, name: string, settings?: object) => {
          const enc = { id, name, settings, release: () => {} };
          encoders.push(enc);
          return enc;
        },
      },
      AdvancedRecordingFactory: {
        create: () => {
          const rec = {} as Record<string, unknown>;
          recordings.push(rec);
          return rec as never;
        },
        destroy: () => {},
      },
      AdvancedReplayBufferFactory: { create: () => ({}) as never, destroy: () => {} },
    },
  };
}

const OUTPUTS_CFG = {
  encoderId: 'obs_nvenc_h264_tex',
  encoderSettings: { rate_control: 'CQP', cqp: 20 },
  context: { destroy: () => {} } as never,
  outputDir: 'D:\\clips',
  mixer: 0b111,
  replaySeconds: 40,
  onSignal: () => {},
};

describe('PIPELINE_SETTING_KEYS — catálogo de lo que reconstruye el pipeline', () => {
  it('cubre toda clave `settings.x` que obs.ts lee al construir (o que se aplica en caliente)', () => {
    // Guarda contra la desincronización: si alguien añade un ajuste nuevo al pipeline y olvida el
    // catálogo, guardar ese ajuste NO reconstruiría y el cambio no se aplicaría.
    const fuente = readFileSync(resolve(__dirname, '../capture/obs.ts'), 'utf8');
    const leidas = new Set([...fuente.matchAll(/\bsettings\.([a-zA-Z]+)\b/g)].map((m) => m[1]));
    const cubiertas = new Set<string>([...PIPELINE_SETTING_KEYS, ...HOT_SETTING_KEYS]);
    const faltan = [...leidas].filter((k) => !cubiertas.has(k));
    expect(faltan).toEqual([]);
  });

  it('settingsChanged compara por valor, arrays incluidos', () => {
    const a = { ...DEFAULT_CAPTURE_SETTINGS, audioApps: [{ executable: 'Discord.exe', volume: 100, enabled: true }] };
    const b = { ...a, audioApps: [{ executable: 'Discord.exe', volume: 100, enabled: true }] };
    expect(settingsChanged(a, b, PIPELINE_SETTING_KEYS)).toBe(false);
    expect(settingsChanged(a, { ...b, perfOverlayVisible: !a.perfOverlayVisible }, PIPELINE_SETTING_KEYS)).toBe(false);
    expect(settingsChanged(a, { ...b, fps: 30 }, PIPELINE_SETTING_KEYS)).toBe(true);
    expect(settingsChanged(a, { ...b, audioApps: [] }, PIPELINE_SETTING_KEYS)).toBe(true);
  });
});

describe('buildOutputs — encoder de vídeo propio para la grabación', () => {
  it('regresión: la grabación y el replay buffer NO comparten encoder de vídeo', () => {
    // El bug: con un solo encoder, la grabación se engancha a mitad de GOP y libobs descarta
    // frames hasta el siguiente keyframe (keyint 250 → hasta ~4 s perdidos; MP4 de 1 frame si la
    // grabación dura menos que la espera). Con encoder propio arranca con keyframe.
    const { osn, encoders } = fakeOsnOutputs();
    const out = buildOutputs(osn, OUTPUTS_CFG);

    expect(encoders).toHaveLength(2);
    expect(out.recording.videoEncoder).not.toBe(out.replayBuffer.recording.videoEncoder);
    expect(out.encoders).toHaveLength(2);
  });

  it('los dos encoders llevan el mismo id y los mismos ajustes de rate control', () => {
    const { osn, encoders } = fakeOsnOutputs();
    buildOutputs(osn, OUTPUTS_CFG);

    for (const enc of encoders) {
      expect(enc.id).toBe('obs_nvenc_h264_tex');
      expect(enc.settings).toEqual({ rate_control: 'CQP', cqp: 20 });
    }
    // Nombres distintos: libobs renumera si se repiten y el log deja de ser legible.
    expect(new Set(encoders.map((e) => e.name)).size).toBe(2);
    expect(encoders.map((e) => e.name)).toContain('gameclip-venc');
  });

  it('el buffer cuelga de una grabación anfitriona distinta de la real, con el mismo mixer', () => {
    const { osn, recordings } = fakeOsnOutputs();
    const out = buildOutputs(osn, OUTPUTS_CFG);

    expect(recordings).toHaveLength(2);
    expect(out.replayBuffer.recording).toBe(out.bufferHost);
    expect(out.bufferHost).not.toBe(out.recording);
    // Las pistas de audio sí son comunes: mismo bitmask en las tres salidas.
    expect(out.recording.mixer).toBe(0b111);
    expect(out.bufferHost.mixer).toBe(0b111);
    expect(out.replayBuffer.mixer).toBe(0b111);
    expect(out.replayBuffer.usesStream).toBe(false);
    expect(out.recording.path).toBe('D:\\clips');
    expect(out.replayBuffer.duration).toBe(40);
  });
});

/**
 * Estado interno del teardown. Se llega por cast, igual que con `buildAudioSources` arriba:
 * `teardownPipeline` es privado y montar un `buildPipeline` falso entero (contexto de vídeo,
 * encoders, salidas) sería mucho andamiaje para cubrir el mismo comportamiento.
 */
type TeardownInternals = {
  osn: unknown;
  sceneItems: { remove(): void }[];
  sceneSource: { release(): void } | null;
  inputs: { release(): void }[];
  scene: { release(): void } | null;
  outputChannels: number[];
  recording: unknown;
  bufferHost: unknown;
  replayBuffer: unknown;
  encoders: { release(): void }[];
  teardownPipeline(): void;
};

describe('teardownPipeline — fuga de fuentes de vídeo', () => {
  /** osn mínimo: el teardown solo necesita Global.setOutputSource y las factorías de salidas. */
  function fakeOsnTeardown(orden: string[] = []) {
    return {
      Global: { setOutputSource: () => {} },
      AdvancedReplayBufferFactory: { destroy: () => orden.push('replayBuffer.destroy') },
      AdvancedRecordingFactory: {
        destroy: (r: { nombre?: string }) => orden.push(`${r.nombre ?? 'recording'}.destroy`),
      },
    };
  }

  it('regresión: elimina los scene items, y ANTES de soltar la escena', () => {
    // El bug: `scene.add(input)` deja un scene item con su propia referencia a la fuente. Soltar
    // solo el input no baja el refcount a 0, la fuente sobrevive y libobs renumera la siguiente
    // ("gameclip-monitor 2", "3"…). Al cerrar quedaban 9 fuentes de vídeo vivas.
    const orden: string[] = [];
    const capture = new ObsCapture() as unknown as TeardownInternals;
    capture.osn = fakeOsnTeardown();
    capture.sceneItems = [
      { remove: () => orden.push('item1.remove') },
      { remove: () => orden.push('item2.remove') },
    ];
    capture.inputs = [{ release: () => orden.push('input.release') }];
    capture.sceneSource = { release: () => orden.push('sceneSource.release') };
    capture.scene = { release: () => orden.push('scene.release') };
    capture.outputChannels = [1, 2];

    capture.teardownPipeline();

    // Los dos items eliminados…
    expect(orden.filter((o) => o.endsWith('.remove'))).toEqual(['item1.remove', 'item2.remove']);
    // …y ambos ANTES de soltar la escena: después ya no hay a quién pedirle que quite el item.
    expect(orden.indexOf('item2.remove')).toBeLessThan(orden.indexOf('scene.release'));
    // El input se sigue soltando: son DOS referencias distintas (la de la escena y la nuestra).
    expect(orden).toContain('input.release');
    // La escena misma también fugaba: el wrapper de `scene.source` (el del canal 1) trae su propia
    // referencia, y sin soltarla libobs renumeraba «gameclip-scene 2», «3»…
    expect(orden.indexOf('sceneSource.release')).toBeLessThan(orden.indexOf('scene.release'));
  });

  it('deja el registro de scene items vacío para el pipeline siguiente', () => {
    const capture = new ObsCapture() as unknown as TeardownInternals;
    capture.osn = fakeOsnTeardown();
    capture.sceneItems = [{ remove: () => {} }];
    capture.sceneSource = null;
    capture.inputs = [];
    capture.scene = null;
    capture.outputChannels = [];

    capture.teardownPipeline();

    expect(capture.sceneItems).toEqual([]);
  });

  it('destruye las dos grabaciones (real y anfitriona) y suelta los dos encoders, salidas primero', () => {
    const orden: string[] = [];
    const capture = new ObsCapture() as unknown as TeardownInternals;
    capture.osn = fakeOsnTeardown(orden);
    capture.sceneItems = [];
    capture.sceneSource = null;
    capture.inputs = [];
    capture.scene = null;
    capture.outputChannels = [];
    capture.replayBuffer = {};
    capture.recording = { nombre: 'recording' };
    capture.bufferHost = { nombre: 'bufferHost' };
    capture.encoders = [
      { release: () => orden.push('venc.release') },
      { release: () => orden.push('venc-rec.release') },
    ];

    capture.teardownPipeline();

    // Las salidas se destruyen ANTES de soltar los encoders (una salida viva con encoder suelto
    // es un use-after-free en libobs), y la anfitriona también: si se olvida, el encoder del
    // buffer sobrevive al rebuild y libobs renumera («gameclip-venc 2»…).
    expect(orden.slice(0, 3).sort()).toEqual([
      'bufferHost.destroy',
      'recording.destroy',
      'replayBuffer.destroy',
    ]);
    expect(orden.slice(3)).toEqual(['venc.release', 'venc-rec.release']);
    expect(capture.recording).toBeNull();
    expect(capture.bufferHost).toBeNull();
    expect(capture.encoders).toEqual([]);
  });

  it('un remove() que falla no tumba el teardown (best-effort, como el resto)', () => {
    const capture = new ObsCapture() as unknown as TeardownInternals;
    capture.osn = fakeOsnTeardown();
    capture.sceneItems = [
      {
        remove: () => {
          throw new Error('scene item ya inválido');
        },
      },
    ];
    capture.inputs = [];
    capture.scene = null;
    capture.outputChannels = [];

    expect(() => capture.teardownPipeline()).not.toThrow();
    expect(capture.sceneItems).toEqual([]);
  });
});

describe('buildMatchOutput — salida «partida» de los clips automáticos', () => {
  it('lleva encoder propio, el mismo mixer y nombre de temporal', () => {
    const { osn, encoders, recordings } = fakeOsnOutputs();
    const out = buildMatchOutput(osn, { ...OUTPUTS_CFG, onSignal: () => {} });
    expect(encoders.map((e) => e.name)).toEqual(['gameclip-venc-match']);
    expect(encoders[0].id).toBe('obs_nvenc_h264_tex');
    expect(recordings).toHaveLength(1);
    expect(out.recording.videoEncoder).toBe(out.encoder);
    expect(out.recording.mixer).toBe(0b111);
    expect(out.recording.format).toBe('mp4');
    expect(out.recording.fileFormat).toBe(MATCH_FILE_FORMAT);
    // La biblioteca ignora los archivos con el prefijo de temporal.
    expect(MATCH_FILE_FORMAT.startsWith('.gameclip-')).toBe(true);
  });

  it('reetiqueta sus señales para que no se confundan con las de la grabación real', () => {
    const { osn } = fakeOsnOutputs();
    const recibidas: { type: string; signal: string }[] = [];
    const out = buildMatchOutput(osn, { ...OUTPUTS_CFG, onSignal: (s) => recibidas.push(s) });
    out.recording.signalHandler({ type: 'recording', signal: 'start', code: 0, error: '' });
    expect(recibidas).toEqual([{ type: MATCH_SIGNAL_TYPE, signal: 'start', code: 0, error: '' }]);
  });
});
