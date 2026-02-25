import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as https from 'node:https';
import { spawn } from 'node:child_process';

const default_sound_url = 'https://www.myinstants.com/media/sounds/roblox-death-sound-effect_69KVqYY.mp3';
const default_error_pattern = '(error|failed|exception|traceback|ERR!|✖)';

type extension_state = {
	last_played_at: number;
	error_regex: RegExp;
	sound_file_path: string | undefined;
	sound_ready: boolean;
	download_in_progress: boolean;
};

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const state: extension_state = {
		last_played_at: 0,
		error_regex: new RegExp(default_error_pattern, 'i'),
		sound_file_path: undefined,
		sound_ready: false,
		download_in_progress: false,
	};
	const execution_error_flags = new WeakMap<vscode.TerminalShellExecution, boolean>();

	await refresh_settings(context, state);

	context.subscriptions.push(
		vscode.commands.registerCommand('deathTerminalErrorSound.testSound', async (): Promise<void> => {
			await play_sound_if_ready(context, state);
		})
	);

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(async (event: vscode.ConfigurationChangeEvent): Promise<void> => {
			if (event.affectsConfiguration('deathTerminalErrorSound')) {
				await refresh_settings(context, state);
			}
		})
	);

	context.subscriptions.push(
		vscode.window.onDidStartTerminalShellExecution((event: vscode.TerminalShellExecutionStartEvent): void => {
			execution_error_flags.set(event.execution, false);
			void track_execution_output(event.execution, state, execution_error_flags);
		})
	);

	context.subscriptions.push(
		vscode.window.onDidEndTerminalShellExecution(async (event: vscode.TerminalShellExecutionEndEvent): Promise<void> => {
			const settings = get_settings();
			if (!settings.enabled) {
				return;
			}

			const now = Date.now();
			if (now - state.last_played_at < settings.cooldown_ms) {
				return;
			}

			const output_matched_error = execution_error_flags.get(event.execution) === true;
			const exited_with_error = typeof event.exitCode === 'number' && event.exitCode !== 0;
			if (!output_matched_error && !exited_with_error) {
				return;
			}

			state.last_played_at = now;
			await play_sound_if_ready(context, state);
		})
	);
}

export function deactivate(): void {
	return;
}

async function refresh_settings(context: vscode.ExtensionContext, state: extension_state): Promise<void> {
	const settings = get_settings();
	state.error_regex = compile_error_regex(settings.pattern);
	await ensure_sound_file(context, state);
	return;
}

function get_settings(): { enabled: boolean; pattern: string; cooldown_ms: number } {
	const config = vscode.workspace.getConfiguration('deathTerminalErrorSound');
	const enabled = config.get<boolean>('enabled', true);
	const pattern = config.get<string>('pattern', default_error_pattern);
	const cooldown_ms = config.get<number>('cooldownMs', 2000);
	return {
		enabled,
		pattern,
		cooldown_ms,
	};
}

function compile_error_regex(pattern: string): RegExp {
	try {
		const regex = new RegExp(pattern, 'i');
		return regex;
	} catch {
		void vscode.window.showWarningMessage('Invalid regex in deathTerminalErrorSound.pattern. Falling back to default pattern.');
		return new RegExp(default_error_pattern, 'i');
	}
}

async function ensure_sound_file(context: vscode.ExtensionContext, state: extension_state): Promise<void> {
	const extension = get_file_extension(default_sound_url);
	const sound_file_path = path.join(context.globalStorageUri.fsPath, `death-terminal-error-sound${extension}`);

	state.sound_file_path = sound_file_path;
	await vscode.workspace.fs.createDirectory(context.globalStorageUri);

	if (fs.existsSync(sound_file_path)) {
		state.sound_ready = true;
		return;
	}

	if (state.download_in_progress) {
		return;
	}

	state.download_in_progress = true;
	state.sound_ready = false;

	try {
		await download_file(default_sound_url, sound_file_path);
		state.sound_ready = true;
	} catch {
		state.sound_ready = false;
		void vscode.window.showWarningMessage('Failed to download default sound.');
	} finally {
		state.download_in_progress = false;
	}

	return;
}

function get_file_extension(url: string): string {
	try {
		const pathname = new URL(url).pathname;
		const parsed = path.extname(pathname).toLowerCase();
		if (parsed === '.wav' || parsed === '.ogg' || parsed === '.mp3') {
			return parsed;
		}
		return '.mp3';
	} catch {
		return '.mp3';
	}
}

async function track_execution_output(
	execution: vscode.TerminalShellExecution,
	state: extension_state,
	error_flags: WeakMap<vscode.TerminalShellExecution, boolean>
): Promise<void> {
	const stream = execution.read();
	for await (const chunk of stream) {
		if (state.error_regex.test(chunk)) {
			error_flags.set(execution, true);
			return;
		}
	}

	return;
}

async function download_file(url: string, destination_path: string): Promise<void> {
	await new Promise<void>((resolve, reject): void => {
		const request = https.get(url, (response): void => {
			if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
				reject(new Error(`Download failed with status ${String(response.statusCode)}`));
				return;
			}

			const file_stream = fs.createWriteStream(destination_path);
			response.pipe(file_stream);
			file_stream.on('finish', (): void => {
				file_stream.close();
				resolve();
			});
			file_stream.on('error', (error): void => {
				reject(error);
			});
		});

		request.on('error', (error): void => {
			reject(error);
		});
	});

	return;
}

async function play_sound_if_ready(context: vscode.ExtensionContext, state: extension_state): Promise<void> {
	if (!state.sound_ready || !state.sound_file_path) {
		await ensure_sound_file(context, state);
	}

	if (!state.sound_file_path || !state.sound_ready) {
		return;
	}

	await play_audio_file(state.sound_file_path);
	return;
}

async function play_audio_file(file_path: string): Promise<void> {
	await new Promise<void>((resolve): void => {
		if (process.platform === 'darwin') {
			spawn('afplay', [file_path], { stdio: 'ignore', detached: true }).unref();
			resolve();
			return;
		}

		if (process.platform === 'win32') {
			const script = `(New-Object Media.SoundPlayer '${file_path.replace(/'/g, "''")}').PlaySync();`;
			spawn('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore', detached: true }).unref();
			resolve();
			return;
		}

		spawn('paplay', [file_path], { stdio: 'ignore', detached: true }).on('error', (): void => {
			spawn('aplay', [file_path], { stdio: 'ignore', detached: true }).on('error', (): void => {
				void vscode.window.showWarningMessage('Could not play sound. Install paplay/aplay or use macOS/Windows defaults.');
			});
		}).unref();
		resolve();
	});

	return;
}
