import { diagnosticStates } from '../diagnosticTranslations';
import { canonicalJson, isChargingProfile } from '../commands/chargingControls';
/**
 * StateWriter - traegt die Antwort der API in den ioBroker-Objektbaum ein.
 *
 * Der Baum spiegelt die Struktur des JSON (E7): Wurzel ist die VIN, darunter genau
 * die Pfade der API; ausgewaehlte Werte werden in km/min dargestellt. Bei einer API der
 * Version `v0` erscheinen neue Felder von selbst, und ein umbenanntes Feld faellt beim
 * naechsten `npm run codegen` als Compile-Fehler auf - statt als Zustand, der still
 * aufhoert sich zu aktualisieren.
 *
 * Drei Regeln, die sich aus den Entscheidungen ergeben:
 *
 * 1. **Objekte entstehen nur fuer Pfade, die tatsaechlich in der Antwort stehen**
 *    (E13). Ohne `include` liefert die API genau die Teile, die das Fahrzeug kann -
 *    das ist die eingebaute Faehigkeitserkennung. Angelegt wird einmal pro Pfad,
 *    danach nur noch geschrieben. **Geloescht wird nie.**
 * 2. **Fehlende Teile werden nicht auf `null` gesetzt** (E8), sondern behalten ihren
 *    letzten Wert und bekommen ein Quality-Flag. Sonst flackert die VIS bei jeder
 *    unvollstaendigen Antwort - und die sind laut Doku Normalbetrieb.
 * 3. **Die Befehls-States entstehen aus derselben Faehigkeitserkennung** wie die
 *    Lese-States (E15): Kein `auxiliaryHeating` in der Antwort, kein Schalter dafuer.
 */
import { vehicleErrors } from '../api/client';
import { newestCapturedAt } from '../api/vehicleData';
import { partFromErrorType } from '../api/parts';
import type { VehicleResponse } from '../api/types';
import { POLLING_REASONS, type PollingStatus } from '../scheduler/pollingStatus';
import { CONFIRMATION_STATUSES, type CommandConfirmation } from '../commands/confirmation';
import {
	CHARGING_CURRENT_SETTINGS,
	CHARGING_LIMIT_PATH,
	CHARGING_MODE_PATH,
	COMMAND_DEFS,
	COMMAND_RESULTS,
	chargingCurrentParameters,
	reportedActivity,
	type CommandReport,
} from './commandDefs';
import { generatedChannels, generatedStateDefs } from './objectDefs.generated';
import { displayConversions, legacyRoleMigration, resolveCommon } from './objectOverlay';
import { localizedObjectName } from './objectNames';
import {
	isIncompleteDefaultObjectName,
	translateFallback,
	translated,
	translatedCommandAction,
	type CompleteObjectName,
	type Translate,
} from '../i18n';

/**
 * Quality-Flag "general problem".
 *
 * Damit ist ein Wert als nicht mehr verlaesslich markiert, ohne ihn zu verlieren -
 * VIS und Skripte koennen ihn weiter anzeigen und sehen zugleich, dass er steht.
 */
export const QUALITY_NOT_GOOD = 0x01;

/** Quality-Flag "good". */
export const QUALITY_GOOD = 0x00;

/**
 * Der Ausschnitt der Adapter-Schnittstelle, den der Writer braucht.
 *
 * Bewusst so schmal: Der Writer kennt keine Adapter-Instanz, die Tests brauchen keine,
 * und ein Test haelt fest, dass eine echte `ioBroker.Adapter` die Schnittstelle
 * erfuellt.
 */
export interface StateApi {
	/** Legt ein Objekt an, sofern es noch keines gibt. Aendert ein bestehendes nicht. */
	setObjectNotExistsAsync(id: string, obj: ioBroker.SettableObject): ioBroker.SetObjectPromise;
	/** Schreibt unbedingt - fuer das Quality-Flag, das `setStateChanged` nicht anfasst. */
	setStateAsync(id: string, state: ioBroker.SettableState): ioBroker.SetStatePromise;
	/** Schreibt nur bei einer Aenderung (E13). */
	setStateChangedAsync(id: string, state: ioBroker.SettableState): ioBroker.SetStateChangedPromise;
	/** Liest den aktuellen Wert - noetig, um die Qualitaet ohne Wertverlust zu senken. */
	getStateAsync(id: string): ioBroker.GetStatePromise;
	/** Liest bestehende Werte nach einem Neustart, inklusive ihrer Qualitaet. */
	getStatesAsync(pattern: string): ioBroker.GetStatesPromise;
	/** Liest vorhandene Metadaten fuer gezielte Objektmigrationen. */
	getObjectAsync(id: string): ioBroker.GetObjectPromise;
	/** Aktualisiert gezielt Metadaten bestehender Objekte. */
	extendObjectAsync(id: string, obj: ioBroker.PartialObject): ioBroker.SetObjectPromise;
	/** Der Adapter-Logger, auf zwei Stufen beschraenkt. */
	log: {
		debug(message: string): void;
		warn(message: string): void;
	};
}

/** Womit der Writer eingerichtet wird. */
export interface StateWriterOptions {
	/** System language for diagnostic selection labels. */
	language?: string;
	/** Der Ausschnitt der Adapter-Schnittstelle, in den geschrieben wird. */
	api: StateApi;
	/** Zeitquelle fuer `info.dataAge`, ersetzbar fuer Tests. */
	now?: () => number;
	/** Backend-Uebersetzung fuer Warnungen. */
	t?: Translate;
}

/** Einheiten der Zieltemperatur. Die Skala steht im Geschwisterfeld `unit`. */
const TEMPERATURE_UNITS: Readonly<Record<string, string>> = {
	CELSIUS: '°C',
	FAHRENHEIT: '°F',
};

/** Die Liste der Ladeprofile bekommt eine eigene Behandlung (E16). */
const PROFILES_PATH = 'chargingProfiles.profiles';

/**
 * Traegt Fahrzeugantworten in den Objektbaum ein und haelt fest, was er dort schon
 * angelegt hat.
 */
export class StateWriter {
	private readonly api: StateApi;
	private readonly now: () => number;
	private readonly t: Translate;
	private readonly language: string;
	/** Serialize diagnostics per vehicle so an older asynchronous write cannot win. */
	private readonly pollingWrites = new Map<string, Promise<void>>();
	/** Preserve the order of acceptance, confirmation and timeout notifications. */
	private readonly confirmationWrites = new Map<string, Promise<void>>();

	/** Bereits angelegte Objekte - Anlage genau einmal pro Pfad (E13). */
	private readonly createdObjects = new Set<string>();
	/** Davon die Zustaende, fuer die Markierung fehlender Teile. */
	private readonly createdStates = new Set<string>();
	private readonly chargingCurrentWritable = new Map<string, boolean>();
	/** Zustaende, die gerade als "nicht gut" markiert sind. */
	private readonly staleStates = new Set<string>();
	/** Bereits gemeldete unbekannte Pfade - eine Warnung je Pfad genuegt. */
	private readonly warnedPaths = new Set<string>();
	private readonly restoredVins = new Set<string>();
	/** Pro Fahrzeug die in der laufenden Antwort tatsaechlich geschriebenen Werte. */
	private readonly observedStates = new Map<string, Set<string>>();

	/**
	 * @param options Adapter-Schnittstelle und Zeitquelle.
	 */
	public constructor(options: StateWriterOptions) {
		this.api = options.api;
		this.now = options.now ?? (() => Date.now());
		this.t = options.t ?? translateFallback;
		this.language = options.language ?? 'en';
	}

	/**
	 * Persist scheduler snapshots in order, independently of the vehicle-data write path.
	 *
	 * @param vin Vehicle identification number.
	 * @param status Immutable scheduler snapshot.
	 */
	public writePollingStatus(vin: string, status: PollingStatus): Promise<void> {
		const previous = this.pollingWrites.get(vin) ?? Promise.resolve();
		const task = previous.catch(() => undefined).then(() => this.writePollingStatusNow(vin, status));
		this.pollingWrites.set(vin, task);
		const cleanup = (): void => {
			if (this.pollingWrites.get(vin) === task) {
				this.pollingWrites.delete(vin);
			}
		};
		void task.then(cleanup, cleanup);
		return task;
	}

	/**
	 * Retain historical success across restarts, but replace the old schedule immediately.
	 *
	 * @param vin Vehicle identification number.
	 * @param status Scheduler snapshot.
	 */
	private async writePollingStatusNow(vin: string, status: PollingStatus): Promise<void> {
		await this.ensureChannel(vin, 'info', translated('Adapter information', 'Adapterinformationen'));
		await this.ensureChannel(vin, 'info.polling', translated('Polling status', 'Abfragestatus'));
		let lastSuccessfulPollAt = status.lastSuccessfulPollAt;
		if (lastSuccessfulPollAt === undefined) {
			const previous = await this.api.getStateAsync(`${vin}.info.polling.lastSuccessfulPollAt`);
			lastSuccessfulPollAt =
				typeof previous?.val === 'number' && Number.isFinite(previous.val) && previous.val >= 0
					? previous.val
					: 0;
		}
		await this.writeDerived(vin, 'info.polling.lastSuccessfulPollAt', lastSuccessfulPollAt, {
			name: translated('Last successful vehicle poll', 'Letzte erfolgreiche Fahrzeugabfrage'),
			type: 'number',
			role: 'date',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, 'info.polling.nextPollAt', status.nextPollAt, {
			name: translated('Next scheduled vehicle poll', 'Nächste geplante Fahrzeugabfrage'),
			type: 'number',
			role: 'date',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, 'info.polling.reason', status.reason, {
			name: translated('Polling reason', 'Grund des Abfragestatus'),
			type: 'string',
			role: 'text',
			read: true,
			write: false,
			states: diagnosticStates(POLLING_REASONS, this.language),
		});
	}

	/**
	 * Mark unfinished observations from a previous process without issuing vehicle requests.
	 * Call before admitting new commands at startup.
	 *
	 * @param vin Configured vehicle.
	 */
	public async interruptCommandConfirmations(vin: string): Promise<void> {
		const prefix = `${vin}.info.commandConfirmation.`;
		const states = await this.api.getStatesAsync(`${prefix}*`);
		for (const [fullId, state] of Object.entries(states)) {
			const start = fullId.indexOf(prefix);
			if (start < 0 || !state) {
				continue;
			}
			const id = fullId.slice(start);
			if (
				/^(charging|airConditioning|auxiliaryHeating|activeVentilation|chargingLimit|chargingMode|chargingCurrent|chargingProfiles\.-?\d+)\.status$/.test(
					id.slice(prefix.length),
				)
			) {
				const labels = diagnosticStates(CONFIRMATION_STATUSES, this.language);
				const object = await this.api.getObjectAsync(id);
				if (object?.type === 'state' && canonicalJson(object.common.states) !== canonicalJson(labels)) {
					await this.api.extendObjectAsync(id, { common: { states: labels } });
				}
				if (state.val === 'WAITING') {
					await this.api.setStateAsync(id, { val: 'INTERRUPTED', ack: true, q: QUALITY_GOOD });
				}
			}
		}
	}

	/**
	 * Persist confirmation snapshots in order without touching lastCommand or control values.
	 *
	 * @param vin Vehicle identification number.
	 * @param confirmation Latest accepted command for a control group.
	 */
	public writeCommandConfirmation(vin: string, confirmation: CommandConfirmation): Promise<void> {
		const previous = this.confirmationWrites.get(vin) ?? Promise.resolve();
		const task = previous.catch(() => undefined).then(() => this.writeCommandConfirmationNow(vin, confirmation));
		this.confirmationWrites.set(vin, task);
		const cleanup = (): void => {
			if (this.confirmationWrites.get(vin) === task) {
				this.confirmationWrites.delete(vin);
			}
		};
		void task.then(cleanup, cleanup);
		return task;
	}

	/**
	 * Write metadata before status so status events can be used as the update signal.
	 *
	 * @param vin Vehicle identification number.
	 * @param confirmation Accepted command and observed outcome.
	 */
	private async writeCommandConfirmationNow(vin: string, confirmation: CommandConfirmation): Promise<void> {
		await this.ensureChannel(vin, 'info', translated('Adapter information', 'Adapterinformationen'));
		const root = 'info.commandConfirmation';
		await this.ensureChannel(vin, root, translated('Command confirmation', 'Befehlsbestätigung'));
		if (confirmation.channel.startsWith('chargingProfiles.')) {
			await this.ensureChannel(
				vin,
				`${root}.chargingProfiles`,
				translated('Charging profiles by id', 'Ladeprofile nach ID'),
			);
		}
		const base = `${root}.${confirmation.channel}`;
		await this.ensureChannel(vin, base, translated('Command confirmation', 'Befehlsbestätigung'));
		await this.writeDerived(vin, `${base}.name`, confirmation.name, {
			name: translated('Last command', 'Letzter Befehl'),
			type: 'string',
			role: 'text',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, `${base}.target`, confirmation.target, {
			name: translated('Command target', 'Befehlsziel'),
			type: 'string',
			role: 'json',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, `${base}.sentAt`, confirmation.sentAt, {
			name: translated('Command accepted at', 'Befehl angenommen am'),
			type: 'number',
			role: 'date',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, `${base}.expiresAt`, confirmation.expiresAt, {
			name: translated('Confirmation deadline', 'Bestätigungsfrist'),
			type: 'number',
			role: 'date',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, `${base}.confirmedAt`, confirmation.confirmedAt, {
			name: translated('Command confirmed at', 'Befehl bestätigt am'),
			type: 'number',
			role: 'date',
			read: true,
			write: false,
		});
		await this.writeDerived(
			vin,
			`${base}.status`,
			confirmation.status,
			{
				name: translated('Confirmation status', 'Bestätigungsstatus'),
				type: 'string',
				role: 'text',
				read: true,
				write: false,
				states: diagnosticStates(CONFIRMATION_STATUSES, this.language),
			},
			true,
		);
	}

	/**
	 * Traegt eine Fahrzeugantwort in den Objektbaum ein.
	 *
	 * @param vin Fahrgestellnummer; sie ist der Geraeteknoten.
	 * @param response Die Antwort, wie der Client sie geliefert hat.
	 */
	public async write(vin: string, response: VehicleResponse): Promise<void> {
		await this.restoreStates(vin);
		this.observedStates.set(vin, new Set());
		try {
			const vehicle = response.vehicle as Record<string, unknown>;
			await this.ensureDevice(vin, vehicle);

			for (const [key, value] of Object.entries(vehicle)) {
				await this.writeNode(vin, key, value);
			}

			await this.writeParkingPositionShortcut(vin, vehicle);
			await this.writeCommandStates(vin, vehicle);
			await this.syncChargingCurrentControls(vin, response);
			await this.writeInfo(vin, vehicle, response);
			await this.markMissingParts(vin, response);
		} finally {
			this.observedStates.delete(vin);
		}
	}

	/**
	 * Uebernimmt vorhandene Daten-States, ohne Objekte zu veraendern.
	 *
	 * @param vin Fahrgestellnummer.
	 */
	private async restoreStates(vin: string): Promise<void> {
		if (this.restoredVins.has(vin)) {
			return;
		}
		const states = await this.api.getStatesAsync(`${vin}.*`);
		for (const [fullId, state] of Object.entries(states)) {
			// ioBroker liefert volle IDs, das Adapter-Doppel relative IDs.
			const start = fullId.indexOf(`${vin}.`);
			if (start < 0 || !state) {
				continue;
			}
			const id = fullId.slice(start);
			if (!this.isDataState(vin, id)) {
				continue;
			}
			this.createdStates.add(id);
			if ((state.q ?? QUALITY_GOOD) !== QUALITY_GOOD) {
				this.staleStates.add(id);
			}
		}
		this.restoredVins.add(vin);
	}

	/**
	 * Adapterberichte und Befehlsknoepfe sind keine Fahrzeugmesswerte.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param id Relative Zustands-ID mit VIN.
	 * @returns Ob die Qualitaet von einer Fahrzeugantwort abhaengt.
	 */
	private isDataState(vin: string, id: string): boolean {
		const path = id.slice(vin.length + 1);
		return (
			path !== 'refresh' &&
			!path.startsWith('info.') &&
			!/^chargingProfiles\.profiles\.-?\d+\.edit\./.test(path) &&
			!COMMAND_DEFS.some(def => path === `${def.part}.start` || path === `${def.part}.stop`)
		);
	}

	/**
	 * Schreibt das Ergebnis eines Befehls nach `<vin>.info.lastCommand.*`.
	 *
	 * Und quittiert den ausloesenden Zustand, sofern der Befehl hinausging. Dafuer
	 * genuegt `setStateChanged` nicht: Der Nutzer hat den Wert bereits geschrieben, nur
	 * eben mit `ack: false` - der Wert ist also derselbe, und geschrieben werden muss
	 * trotzdem.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param report Was mit dem Befehl geschehen ist.
	 */
	public async writeCommandResult(vin: string, report: CommandReport): Promise<void> {
		await this.ensureDevice(vin, {});
		await this.ensureChannel(vin, 'info', translated('Adapter information', 'Adapterinformationen'));
		await this.ensureChannel(vin, 'info.lastCommand', translated('Last command', 'Letzter Befehl'));

		await this.writeDerived(vin, 'info.lastCommand.name', report.name, {
			name: translated('Last command', 'Letzter Befehl'),
			type: 'string',
			role: 'text',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, 'info.lastCommand.result', report.result, {
			name: translated('Result of the last command', 'Ergebnis des letzten Befehls'),
			type: 'string',
			role: 'text',
			read: true,
			write: false,
			states: { ...COMMAND_RESULTS },
		});
		await this.writeDerived(vin, 'info.lastCommand.timestamp', report.timestamp, {
			name: translated('When the last command was processed', 'Zeitpunkt der Verarbeitung des letzten Befehls'),
			type: 'number',
			role: 'date',
			read: true,
			write: false,
		});
		await this.writeDerived(vin, 'info.lastCommand.problemType', report.problemType ?? '', {
			name: translated('Problem type reported by the API', 'Von der API gemeldeter Problemtyp'),
			type: 'string',
			role: 'text',
			read: true,
			write: false,
		});

		if (report.acknowledge) {
			await this.api.setStateAsync(`${vin}.${report.acknowledge.path}`, {
				val: report.acknowledge.value,
				ack: true,
			});
		}
	}

	/**
	 * Legt den Geraeteknoten an.
	 *
	 * Der Name kommt aus dem Fahrzeugnamen, ersatzweise dem Kennzeichen. Er wird nur
	 * bei der Anlage gesetzt: Wer das Fahrzeug spaeter in der App umbenennt, hat den
	 * Namen im ioBroker-Objekt bereits von Hand in der Hand.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param vehicle Die Fahrzeugdaten der Antwort.
	 */
	private async ensureDevice(vin: string, vehicle: Record<string, unknown>): Promise<void> {
		if (this.createdObjects.has(vin)) {
			return;
		}
		const name = [vehicle.name, vehicle.licensePlate].find(v => typeof v === 'string' && v.length > 0);
		await this.api.setObjectNotExistsAsync(vin, {
			type: 'device',
			common: { name: (name as string | undefined) ?? vin },
			native: {},
		});
		this.createdObjects.add(vin);
	}

	/**
	 * Schreibt einen Knoten des Antwortbaums, je nach Art als Kanal, Liste oder Wert.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param path Punktpfad unterhalb des Geraeteknotens.
	 * @param value Der Wert aus der Antwort.
	 */
	private async writeNode(vin: string, path: string, value: unknown): Promise<void> {
		if (value === null || value === undefined) {
			return;
		}
		if (Array.isArray(value)) {
			await this.writeArrayNode(vin, path, value);
			return;
		}
		if (typeof value === 'object') {
			await this.writeObjectNode(vin, path, value as Record<string, unknown>);
			return;
		}
		await this.writeLeaf(vin, path, value as ioBroker.StateValue);
	}

	/**
	 * Legt einen Kanal an und steigt in seine Felder ab.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param path Punktpfad des Kanals.
	 * @param node Der Teilbaum.
	 */
	private async writeObjectNode(vin: string, path: string, node: Record<string, unknown>): Promise<void> {
		const generatedName = generatedChannels[path];
		await this.ensureChannel(
			vin,
			path,
			localizedObjectName(path, generatedName ?? path),
			generatedName ? [generatedName] : [path],
		);

		// Die Zieltemperatur traegt ihre Skala im Geschwisterfeld `unit`. Aus der Spec
		// laesst sich die Einheit deshalb nicht ableiten, aus den Daten schon.
		const unit =
			typeof node.unit === 'string' && node.value !== undefined ? TEMPERATURE_UNITS[node.unit] : undefined;

		for (const [key, value] of Object.entries(node)) {
			const childPath = `${path}.${key}`;
			if (key === 'value' && unit) {
				await this.writeLeaf(vin, childPath, value as ioBroker.StateValue, { unit });
				continue;
			}
			await this.writeNode(vin, childPath, value);
		}
	}

	/**
	 * Schreibt eine Liste.
	 *
	 * Die Ladeprofile bekommen eigene Knoten je Profil-ID (E16), alle anderen Listen
	 * landen als JSON-Zeichenkette in einem Zustand: Sie sind read-only und aendern
	 * sich alle paar Monate - ein Objektbaum brachte dort nichts ausser Objekten, die
	 * nie jemand aufraeumt.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param path Punktpfad der Liste.
	 * @param value Die Liste.
	 */
	private async writeArrayNode(vin: string, path: string, value: unknown[]): Promise<void> {
		if (path === PROFILES_PATH) {
			await this.writeChargingProfiles(vin, value);
			return;
		}
		await this.writeLeaf(vin, path, JSON.stringify(value));
	}

	/**
	 * Legt je Ladeprofil einen Knoten unter seiner ID an.
	 *
	 * ID-basiert und nicht ueber den Index: Wer in der App ein Profil loescht,
	 * verschiebt sonst alle folgenden - `profiles.0` zeigte danach still auf ein
	 * anderes Profil (E16).
	 *
	 * @param vin Fahrgestellnummer.
	 * @param profiles Die Profile aus der Antwort.
	 */
	private async writeChargingProfiles(vin: string, profiles: unknown[]): Promise<void> {
		await this.ensureChannel(vin, PROFILES_PATH, translated('Charging profiles by id', 'Ladeprofile nach ID'));

		for (const entry of profiles) {
			if (typeof entry !== 'object' || entry === null) {
				continue;
			}
			const profile = entry as Record<string, unknown>;
			const id = profile.id;
			// Reject unsafe path components instead of replacing characters: replacement
			// could merge different profiles into the same object path.
			if (
				!(typeof id === 'number' && Number.isInteger(id)) &&
				!(typeof id === 'string' && id.length > 0 && !/[^a-zA-Z0-9_-]/.test(id))
			) {
				this.api.log.warn(this.t('Skipping charging profile with an invalid ID.'));
				continue;
			}
			const base = `${PROFILES_PATH}.${id}`;
			const settings = (profile.settings ?? {}) as Record<string, unknown>;
			await this.ensureChannel(vin, base, typeof profile.name === 'string' ? profile.name : `Profile ${id}`);

			if (isChargingProfile(profile)) {
				await this.writeDerived(vin, `${base}.configurationJson`, canonicalJson(profile), {
					name: translated('Charging profile settings', 'Einstellungen des Ladeprofils'),
					type: 'string',
					role: 'json',
					read: true,
					write: true,
				});
			}

			// Die Profilebene steht nicht im Generat - die Spec kennt dort eine Liste,
			// keine benannten Pfade. Das `common` entsteht deshalb aus einer
			// synthetischen Definition; die Endungsregeln des Overlays greifen wie
			// ueberall sonst, `targetStateOfChargeInPercent` bekommt also Prozent.
			if (profile.name !== undefined) {
				await this.writeDerived(
					vin,
					`${base}.name`,
					profile.name as ioBroker.StateValue,
					resolveCommon(`${base}.name`, { type: 'string', desc: 'Name of the charging profile' }),
				);
			}
			if (settings.targetStateOfChargeInPercent !== undefined) {
				const path = `${base}.targetStateOfChargeInPercent`;
				await this.writeDerived(
					vin,
					path,
					settings.targetStateOfChargeInPercent as ioBroker.StateValue,
					resolveCommon(path, { type: 'number', desc: 'Target charging level of this profile' }),
				);
			}
			// Alles unterhalb der Profilebene als JSON - so geht nichts verloren, ohne
			// dass dutzende Objekte entstehen, die niemand pflegt.
			await this.writeJsonLeaf(
				vin,
				`${base}.settingsJson`,
				profile.settings,
				translated('Charging profile settings', 'Einstellungen des Ladeprofils'),
			);
			await this.writeJsonLeaf(
				vin,
				`${base}.timersJson`,
				profile.timers,
				translated('Charging timers', 'Ladezeitpläne'),
			);
			await this.writeJsonLeaf(
				vin,
				`${base}.preferredChargingTimesJson`,
				profile.preferredChargingTimes,
				translated('Preferred charging times', 'Bevorzugte Ladezeiten'),
			);
		}
	}

	/**
	 * Schreibt einen Wert als JSON-Zustand, sofern er vorhanden ist.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param path Punktpfad des Zustands.
	 * @param value Der Wert; undefined legt nichts an.
	 * @param name Anzeigename des Zustands.
	 */
	private async writeJsonLeaf(
		vin: string,
		path: string,
		value: unknown,
		name: ioBroker.StringOrTranslated,
	): Promise<void> {
		if (value === undefined) {
			return;
		}
		await this.writeDerived(vin, path, JSON.stringify(value), {
			name,
			type: 'string',
			role: 'json',
			read: true,
			write: false,
		});
	}

	/**
	 * Legt einen Zustand an, den der Adapter selbst bildet, und schreibt seinen Wert.
	 *
	 * Fuer `info.*`, die Position als `lat;lon` und die Profilebene: Diese Pfade stehen
	 * nicht im Generat und sollen deshalb auch keine Warnung ueber eine geaenderte Spec
	 * ausloesen - ihr `common` steht hier im Code.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param path Punktpfad des Zustands.
	 * @param value Der Wert.
	 * @param common Das vollstaendige `common`.
	 * @param forceWrite Emit an event even when the value is unchanged.
	 */
	private async writeDerived(
		vin: string,
		path: string,
		value: ioBroker.StateValue,
		common: ioBroker.StateCommon,
		forceWrite = false,
	): Promise<void> {
		const id = `${vin}.${path}`;
		if (!this.createdObjects.has(id)) {
			await this.api.setObjectNotExistsAsync(id, { type: 'state', common, native: {} });
			await this.migrateStandardName(id, common.name);
			this.createdObjects.add(id);
			this.createdStates.add(id);
			if (common.states && (path === 'info.polling.reason' || path.startsWith('info.commandConfirmation.'))) {
				const existing = await this.api.getObjectAsync(id);
				if (canonicalJson(existing?.common.states) !== canonicalJson(common.states)) {
					await this.api.extendObjectAsync(id, { common: { states: common.states } });
				}
			}
		}
		if (forceWrite) {
			await this.api.setStateAsync(id, { val: value, ack: true, q: QUALITY_GOOD });
		} else {
			await this.writeValue(id, value);
		}
	}

	/**
	 * Legt den Zustand an, falls noetig, und schreibt seinen Wert.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param path Punktpfad des Zustands.
	 * @param value Der Wert.
	 * @param overrides Ergaenzungen zum `common`, die sich erst aus den Daten ergeben.
	 */
	private async writeLeaf(
		vin: string,
		path: string,
		value: ioBroker.StateValue,
		overrides: Partial<ioBroker.StateCommon> = {},
	): Promise<void> {
		const id = `${vin}.${path}`;
		const conversion = displayConversions[path];
		if (!this.createdObjects.has(id)) {
			const common = { ...this.commonFor(path, value), ...overrides };
			await this.api.setObjectNotExistsAsync(id, {
				type: 'state',
				common,
				native: {},
			});
			await this.migrateStateMetadata(id, path, common);
			if (path === CHARGING_MODE_PATH) {
				await this.api.extendObjectAsync(id, { common: { write: true, states: common.states } });
			}
			if (path === CHARGING_LIMIT_PATH) {
				// Upgrade the existing read-only setting without replacing user metadata.
				const existing = await this.api.getObjectAsync(id);
				await this.api.extendObjectAsync(id, {
					common: {
						write: true,
						min: 50,
						max: 100,
						step: 10,
						...(existing?.common.role === 'value.battery' ? { role: 'level' } : {}),
					},
				});
			}
			await this.migrateStandardName(id, common.name, [generatedStateDefs[path]?.desc ?? path, path]);
			if (conversion) {
				const existing = await this.api.getObjectAsync(id);
				const oldName = generatedStateDefs[path]?.desc;
				const replaceName = existing?.common.name === oldName || existing?.common.name === path;
				if (existing?.common.unit !== conversion.unit || replaceName) {
					await this.api.extendObjectAsync(id, {
						common: {
							unit: conversion.unit,
							...(replaceName ? { name: conversion.name } : {}),
						},
					});
				}
			}
			this.createdObjects.add(id);
			this.createdStates.add(id);
		}
		// Immer vom API-Wert ausgehen: Ein Neustart darf gespeicherte km/min nicht erneut teilen.
		await this.writeValue(id, conversion && typeof value === 'number' ? value / conversion.divisor : value);
	}

	/**
	 * Migrates known legacy roles and adds enum choices introduced by the API.
	 *
	 * @param id Relative Objekt-ID inklusive VIN.
	 * @param path Punktpfad relativ zur VIN.
	 * @param common Aktuelle Soll-Metadaten.
	 */
	private async migrateStateMetadata(id: string, path: string, common: ioBroker.StateCommon): Promise<void> {
		const existing = await this.api.getObjectAsync(id);
		if (!existing || existing.type !== 'state') {
			return;
		}
		const patch = legacyRoleMigration(path, existing.common, common) ?? {};
		if (
			path === 'charging.status.state' ||
			path === 'charging.status.chargingErrorReason' ||
			path === 'charging.status.plugConnectionState' ||
			path === 'charging.status.plugLockState'
		) {
			const states = existing.common.states;
			// A string refers to an external enum; preserve that explicit user setting.
			if (typeof states !== 'string' && common.states && typeof common.states !== 'string') {
				const missing = Object.entries(common.states).filter(([key]) => !Object.hasOwn(states ?? {}, key));
				if (missing.length > 0) {
					patch.states = { ...states, ...Object.fromEntries(missing) };
				}
			}
		}
		if (Object.keys(patch).length > 0) {
			await this.api.extendObjectAsync(id, { common: patch });
		}
	}

	/**
	 * Baut das `common` eines Zustands.
	 *
	 * Steht der Pfad nicht im Generat, hat Skoda die Spec vermutlich erweitert. Dann
	 * wird der Zustand trotzdem angelegt - mit geratenem Typ und einer Warnung, denn
	 * ein stiller Datenverlust waere schlimmer als ein ungenaues `common`.
	 *
	 * @param path Punktpfad des Zustands.
	 * @param value Der Wert, aus dem der Typ notfalls geraten wird.
	 * @returns Das `common` fuer `setObjectNotExists`.
	 */
	private commonFor(path: string, value: ioBroker.StateValue): ioBroker.StateCommon {
		const def = generatedStateDefs[path];
		if (def) {
			return resolveCommon(path, def);
		}
		if (!this.warnedPaths.has(path)) {
			this.warnedPaths.add(path);
			// Ohne VIN: Die Meldung landet im Log und das Log im Forum (E14).
			this.api.log.warn(
				this.t(
					'Unknown path "%s" in the response; Škoda probably extended the specification. The state is created with an inferred type; run "npm run codegen" to add it.',
					path,
				),
			);
		}
		const type = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
		return { name: path, type, role: 'state', read: true, write: false };
	}

	/**
	 * Legt einen Kanal an.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param path Punktpfad des Kanals.
	 * @param name Anzeigename, ersatzweise der Pfad.
	 * @param legacyNames Bisherige Standardnamen, die migriert werden duerfen.
	 */
	private async ensureChannel(
		vin: string,
		path: string,
		name?: ioBroker.StringOrTranslated,
		legacyNames?: readonly string[],
	): Promise<void> {
		const id = `${vin}.${path}`;
		if (this.createdObjects.has(id)) {
			return;
		}
		await this.api.setObjectNotExistsAsync(id, {
			type: 'channel',
			common: { name: name ?? path },
			native: {},
		});
		await this.migrateStandardName(id, name, legacyNames);
		this.createdObjects.add(id);
	}

	/**
	 * Replaces only adapter-provided English names, preserving user customizations.
	 *
	 * @param id Relative Objekt-ID.
	 * @param name Neuer vollstaendig uebersetzter Standardname.
	 * @param legacyNames Bisherige Standardnamen.
	 */
	private async migrateStandardName(
		id: string,
		name: ioBroker.StringOrTranslated | undefined,
		legacyNames: readonly string[] = [],
	): Promise<void> {
		if (!name || typeof name === 'string') {
			return;
		}
		const existing = await this.api.getObjectAsync(id);
		if (existing && isIncompleteDefaultObjectName(existing.common.name, name as CompleteObjectName, legacyNames)) {
			await this.api.extendObjectAsync(id, { common: { name } });
		}
	}

	/**
	 * Schreibt einen Wert und hebt dabei eine bestehende Markierung auf.
	 *
	 * `setStateChanged` allein genuegt nicht: Kommt ein Teil mit unveraendertem Wert
	 * zurueck, wuerde gar nicht geschrieben - und das Quality-Flag bliebe stehen,
	 * obwohl der Wert wieder frisch ist.
	 *
	 * @param id Vollstaendige Zustands-ID.
	 * @param val Der Wert.
	 */
	private async writeValue(id: string, val: ioBroker.StateValue): Promise<void> {
		this.observedStates.get(id.split('.')[0])?.add(id);
		if (this.staleStates.has(id)) {
			await this.api.setStateAsync(id, { val, ack: true, q: QUALITY_GOOD });
			this.staleStates.delete(id);
			return;
		}
		await this.api.setStateChangedAsync(id, { val, ack: true });
	}

	/**
	 * Zusaetzlicher Zustand `parkingPosition.position` im Format `lat;lon`.
	 *
	 * Eine Ausnahme vom 1:1-Prinzip (E7): VIS-Karten und Geofence-Adapter
	 * erwarten beide Koordinaten in einem Zustand.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param vehicle Die Fahrzeugdaten.
	 */
	private async writeParkingPositionShortcut(vin: string, vehicle: Record<string, unknown>): Promise<void> {
		const parking = vehicle.parkingPosition as Record<string, unknown> | undefined;
		const coordinates = parking?.gpsCoordinates as Record<string, unknown> | undefined;
		if (typeof coordinates?.latitude !== 'number' || typeof coordinates.longitude !== 'number') {
			return;
		}
		await this.writeDerived(vin, 'parkingPosition.position', `${coordinates.latitude};${coordinates.longitude}`, {
			name: translated('Parking position as lat;lon', 'Parkposition als lat;lon'),
			type: 'string',
			role: 'value.gps',
			read: true,
			write: false,
		});
	}

	/**
	 * Legt die Befehls-States der Domaenen an, die das Fahrzeug tatsaechlich liefert.
	 *
	 * Der Schalter traegt den Soll-Zustand, die beiden Knoepfe erzwingen einen Aufruf
	 * (E6). Geschrieben wird hier nur der Ist-Zustand des Schalters mit `ack: true`;
	 * was ein Nutzer hineinschreibt, wertet die CommandQueue aus.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param vehicle Die Fahrzeugdaten.
	 */
	private async writeCommandStates(vin: string, vehicle: Record<string, unknown>): Promise<void> {
		for (const def of COMMAND_DEFS) {
			const block = vehicle[def.part];
			if (typeof block !== 'object' || block === null) {
				continue;
			}

			const enabledId = `${vin}.${def.part}.enabled`;
			if (!this.createdObjects.has(enabledId)) {
				await this.api.setObjectNotExistsAsync(enabledId, {
					type: 'state',
					common: {
						name: translated(def.label, def.labelDe),
						type: 'boolean',
						role: 'switch',
						read: true,
						write: true,
					},
					native: {},
				});
				await this.migrateStandardName(enabledId, translated(def.label, def.labelDe));
				this.createdObjects.add(enabledId);
				this.createdStates.add(enabledId);

				for (const action of ['start', 'stop'] as const) {
					const buttonId = `${vin}.${def.part}.${action}`;
					await this.api.setObjectNotExistsAsync(buttonId, {
						type: 'state',
						common: {
							name: translatedCommandAction(def.label, def.labelDe, action),
							type: 'boolean',
							role: 'button',
							read: false,
							write: true,
						},
						native: {},
					});
					await this.migrateStandardName(buttonId, translatedCommandAction(def.label, def.labelDe, action));
					this.createdObjects.add(buttonId);
				}
			}

			const current = readPath(block as Record<string, unknown>, def.statePath);
			const active = reportedActivity(def, current);
			if (active !== undefined) {
				await this.writeValue(enabledId, active);
			}
		}
	}

	/**
	 * Updates writability when the vehicle's advertised charging-current parameters change.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param response Latest vehicle data and its per-part errors.
	 */
	private async syncChargingCurrentControls(vin: string, response: VehicleResponse): Promise<void> {
		const parameters = chargingCurrentParameters(response);
		for (const setting of CHARGING_CURRENT_SETTINGS) {
			const path = `charging.${setting.statePath}`;
			const id = `${vin}.${path}`;
			const write = parameters.has(setting.field);
			if (this.chargingCurrentWritable.get(id) === write) {
				continue;
			}
			const existing = await this.api.getObjectAsync(id);
			const states = Object.fromEntries(setting.values.map(value => [String(value), String(value)]));
			if (!existing && write) {
				for (const channel of ['charging', 'charging.settings']) {
					await this.ensureChannel(
						vin,
						channel,
						localizedObjectName(channel, generatedChannels[channel] ?? channel),
					);
				}
				const common = this.commonFor(path, setting.values[0]);
				await this.api.setObjectNotExistsAsync(id, {
					type: 'state',
					common: { ...common, write, states },
					native: {},
				});
			} else if (
				existing?.type === 'state' &&
				(existing.common.write !== write ||
					(write && canonicalJson(existing.common.states) !== canonicalJson(states)))
			) {
				await this.api.extendObjectAsync(id, { common: write ? { write, states } : { write } });
			}
			this.chargingCurrentWritable.set(id, write);
		}
	}

	/**
	 * Schreibt die Zustaende unter `<vin>.info`.
	 *
	 * `dataAge` ist der Abstand zum juengsten `carCapturedTimestamp` der Antwort. Ohne
	 * ihn haelt man tagealte Werte fuer aktuelle - die Werte bleiben laut E8 ja
	 * absichtlich stehen. `lastErrors` wird auch dann geschrieben, wenn nichts fehlt:
	 * Sonst bliebe die Fehlerliste des letzten Ausfalls stehen.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param vehicle Die Fahrzeugdaten.
	 * @param response Die vollstaendige Antwort.
	 */
	private async writeInfo(vin: string, vehicle: Record<string, unknown>, response: VehicleResponse): Promise<void> {
		await this.ensureChannel(vin, 'info', translated('Adapter information', 'Adapterinformationen'));

		const captured = newestCapturedAt(vehicle);
		if (captured !== undefined) {
			await this.writeDerived(vin, 'info.dataAge', Math.max(0, Math.round((this.now() - captured) / 1000)), {
				name: translated('Age of the newest vehicle data', 'Alter der neuesten Fahrzeugdaten'),
				type: 'number',
				role: 'value.interval',
				unit: 's',
				read: true,
				write: false,
			});
		}

		await this.writeDerived(vin, 'info.lastErrors', JSON.stringify(vehicleErrors(response)), {
			name: translated('Errors reported with the last response', 'Mit der letzten Antwort gemeldete Fehler'),
			type: 'string',
			role: 'json',
			read: true,
			write: false,
		});
	}

	/**
	 * Markiert die Zustaende der Teile, die in dieser Antwort gefehlt haben.
	 *
	 * Der Wert bleibt stehen, nur die Qualitaet wird schlecht (E8). Betroffen sind
	 * Teile, die die API selbst in `errors[]` gemeldet hat, und fehlende Felder
	 * innerhalb gelieferter Teile. Ein Teil,
	 * das per `include` gar nicht angefordert wurde, fehlt nicht, es wurde nur nicht
	 * aufgefrischt. Wie alt die Daten sind, sagt `info.dataAge`.
	 *
	 * @param vin Fahrgestellnummer.
	 * @param response Die vollstaendige Antwort.
	 */
	private async markMissingParts(vin: string, response: VehicleResponse): Promise<void> {
		const failedParts = new Set<string>();
		for (const error of vehicleErrors(response)) {
			const part = partFromErrorType(error.type);
			if (part) {
				failedParts.add(part);
			}
		}
		const vehicle = response.vehicle as Record<string, unknown>;
		for (const id of this.createdStates) {
			if (!id.startsWith(`${vin}.`) || !this.isDataState(vin, id)) {
				continue;
			}
			const part = id.slice(vin.length + 1).split('.')[0];
			if (failedParts.has(part) || (Object.hasOwn(vehicle, part) && !this.observedStates.get(vin)?.has(id))) {
				await this.markStale(id);
			}
		}
	}

	/**
	 * Setzt das Quality-Flag eines Zustands, ohne seinen Wert anzutasten.
	 *
	 * @param id Vollstaendige Zustands-ID.
	 */
	private async markStale(id: string): Promise<void> {
		if (this.staleStates.has(id)) {
			return;
		}
		const current = await this.api.getStateAsync(id);
		if (!current) {
			return;
		}
		if ((current.q ?? QUALITY_GOOD) === QUALITY_NOT_GOOD) {
			this.staleStates.add(id);
			return;
		}
		await this.api.setStateAsync(id, { val: current.val, ack: true, q: QUALITY_NOT_GOOD });
		this.staleStates.add(id);
	}
}

/**
 * Liest einen Punktpfad aus einem Objekt.
 *
 * @param node Das Objekt.
 * @param path Punktpfad, z.B. `status.state`.
 * @returns Der Wert, oder undefined.
 */
function readPath(node: Record<string, unknown>, path: string): unknown {
	let current: unknown = node;
	for (const key of path.split('.')) {
		if (typeof current !== 'object' || current === null) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}
