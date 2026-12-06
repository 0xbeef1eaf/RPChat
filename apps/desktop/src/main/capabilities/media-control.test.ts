import { describe, expect, it } from 'vitest';
import { buildArgv, defaultTemplates } from '../commands.js';
import { MediaControl, checkMediaUri, controlVars, isAllowedMediaUri, parseControlRequest } from './media-control.js';

describe('parseControlRequest', () => {
  it('takes every action, and a volume between 0 and 1', () => {
    for (const action of ['play', 'pause', 'toggle', 'next', 'previous'] as const) expect(parseControlRequest({ action })).toEqual({ action });
    expect(parseControlRequest({ action: 'volume', value: 0.4 })).toEqual({ action: 'volume', value: 0.4 });
    expect(parseControlRequest('next')).toEqual({ action: 'next' });
  });

  it('refuses unknown actions, bad volumes and stray values', () => {
    expect(() => parseControlRequest({ action: 'stop' })).toThrow(/action must be one of/);
    expect(() => parseControlRequest(undefined)).toThrow(/expects/);
    expect(() => parseControlRequest({ action: 'volume' })).toThrow(/between 0 and 1/);
    expect(() => parseControlRequest({ action: 'volume', value: 1.5 })).toThrow(/between 0 and 1/);
    expect(() => parseControlRequest({ action: 'volume', value: Number.NaN })).toThrow(/between 0 and 1/);
    expect(() => parseControlRequest({ action: 'next', value: 2 })).toThrow(/takes no value/);
  });
});

describe('controlVars and the playerctl template', () => {
  it('maps actions to playerctl verbs', () => {
    expect(controlVars({ action: 'toggle' })).toEqual({ action: 'play-pause', value: '' });
    expect(controlVars({ action: 'next' })).toEqual({ action: 'next', value: '' });
    expect(controlVars({ action: 'volume', value: 0.333 })).toEqual({ action: 'volume', value: '0.33' });
  });

  it('defaults to playerctl when it is installed, dropping an empty value', () => {
    const tpl = defaultTemplates('linux', {}, (n) => n === 'playerctl').mediaControl;
    expect(tpl.command).toBe('playerctl {action} {value}');
    expect(buildArgv(tpl, controlVars({ action: 'next' }), 'linux')).toMatchObject({ file: 'playerctl', args: ['next'] });
    expect(buildArgv(tpl, controlVars({ action: 'volume', value: 0.5 }), 'linux')).toMatchObject({ file: 'playerctl', args: ['volume', '0.5'] });
    expect(defaultTemplates('linux', {}, () => false).mediaControl.command).toBe('');
  });
});

describe('media URI allowlist', () => {
  it('opens spotify URIs and links to music services', () => {
    for (const uri of [
      'spotify:playlist:37i9dQZF1DX4sWSpwq3LiO',
      'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      'https://open.spotify.com/playlist/37i9dQZF1DX4sWSpwq3LiO?si=abc',
      'https://music.youtube.com/watch?v=abc',
      'https://artist.bandcamp.com/album/x',
      'https://soundcloud.com/a/b',
    ]) {
      expect(isAllowedMediaUri(uri), uri).toBe(true);
    }
  });

  it('refuses everything else', () => {
    for (const uri of [
      'https://example.com/',
      'http://open.spotify.com/playlist/x',
      'https://open.spotify.com.evil.com/x',
      'https://evilbandcamp.com/x',
      'https://bandcamp.com.evil.com/',
      'https://user:pw@open.spotify.com/x',
      'https://open.spotify.com:8443/x',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'spotify:playlist:x y',
      'spotify:track:<script>',
      'steam://run/1',
      'https://www.youtube.com/watch?v=abc',
      '',
      42,
      'https://open.spotify.com/' + 'a'.repeat(3000),
    ]) {
      expect(isAllowedMediaUri(uri), String(uri)).toBe(false);
    }
    expect(() => checkMediaUri('https://example.com')).toThrow(/only opens media links/);
  });
});

describe('MediaControl', () => {
  const make = (result: { code: number; stdout: string; stderr: string }) => {
    const runs: Array<Record<string, string>> = [];
    const opened: string[] = [];
    const control = new MediaControl({
      commands: {
        run: async (_name, vars) => {
          runs.push(vars);
          return result;
        },
        resolve: async () => ({ command: 'playerctl {action} {value}' }),
      },
      nowPlaying: async () => ({ title: 'Next song', status: 'playing' }),
      openExternal: async (uri) => {
        opened.push(uri);
      },
      sleep: async () => undefined,
    });
    return { control, runs, opened };
  };

  it('runs the template and reads back what plays', async () => {
    const { control, runs } = make({ code: 0, stdout: '', stderr: '' });
    await expect(control.control({ action: 'next' })).resolves.toEqual({ title: 'Next song', status: 'playing' });
    expect(runs).toEqual([{ action: 'next', value: '' }]);
  });

  it('says when no player is running, and quotes other failures', async () => {
    await expect(make({ code: 1, stdout: '', stderr: 'No players found' }).control.control({ action: 'play' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(make({ code: 2, stdout: '', stderr: 'boom' }).control.control({ action: 'play' })).rejects.toThrow(/Media control command .* exited with 2: boom/);
  });

  it('opens only allowed URIs', async () => {
    const { control, opened } = make({ code: 0, stdout: '', stderr: '' });
    await control.openUri('spotify:album:1');
    await expect(control.openUri('https://example.com')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(opened).toEqual(['spotify:album:1']);
  });
});
