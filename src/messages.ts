import { refinementMessages, type RefinementMessages } from './refinement-messages.js'

const enBase = {
  start: 'Start dictation', stop: 'Stop and transcribe', cancel: 'Cancel', close: 'Dismiss', discard: 'Discard transcript',
  discardAudio: 'Discard recording', cloud: 'Cloud', requesting: 'Connecting to microphone…', recording: 'Recording',
  transcribing: 'Transcribing…', waking: 'Waking up…', review: 'Review transcript', insert: 'Insert',
  truncate: 'Insert truncated', copy: 'Copy full text', overflow: '{count} over the limit', settings: 'Voice settings',
  retry: 'Retry transcription', restart: 'Record again', failed: 'Transcription failed. Recording kept',
  unavailable: 'Recording unavailable', deviceMissing: 'Microphone unavailable', permission: 'Allow microphone access',
  empty: 'No speech detected', interrupted: 'Recording interrupted', tooLarge: 'Invalid or oversized recording',
  notReady: 'Voice input is not ready', disconnected: 'Voice service disconnected',
}

type VoiceBaseMessages = typeof enBase
export type VoiceMessages = RefinementMessages & VoiceBaseMessages

const baseMessages: Record<string, VoiceBaseMessages> = {
  en: enBase,
  zh: {
    start: '开始听写', stop: '停止并转写', cancel: '取消', close: '关闭提示', discard: '丢弃转写', discardAudio: '丢弃录音',
    cloud: '云端', requesting: '正在连接麦克风…', recording: '正在录音', transcribing: '正在转写…', waking: '正在唤醒…',
    review: '请确认插入位置', insert: '插入', truncate: '截断插入', copy: '复制全文', overflow: '超出 {count} 字', settings: '语音设置',
    retry: '重试转写', restart: '重新录音', failed: '转写失败，录音仍在', unavailable: '当前环境无法录音',
    deviceMissing: '麦克风不可用', permission: '请允许使用麦克风', empty: '没有听清，请再说一次', interrupted: '录音中断',
    tooLarge: '录音无效或过长', notReady: '语音输入尚未就绪', disconnected: '语音服务未连接',
  },
  ja: {
    start: '音声入力を開始', stop: '停止して文字起こし', cancel: 'キャンセル', close: '閉じる', discard: '文字起こしを破棄',
    discardAudio: '録音を破棄', cloud: 'クラウド', requesting: 'マイクに接続中…', recording: '録音中', transcribing: '文字起こし中…',
    waking: '起動中…', review: '挿入位置を確認', insert: '挿入', truncate: '省略して挿入', copy: '全文をコピー',
    overflow: '{count} 文字超過', settings: '音声設定', retry: '文字起こしを再試行', restart: '録音し直す',
    failed: '文字起こしに失敗しました。録音は保持されています', unavailable: '録音できません', deviceMissing: 'マイクが使えません',
    permission: 'マイクの使用を許可してください', empty: '音声が検出されませんでした', interrupted: '録音が中断されました',
    tooLarge: '録音が無効または長すぎます', notReady: '音声入力の準備ができていません', disconnected: '音声サービスが切断されました',
  },
  de: {
    start: 'Diktat starten', stop: 'Stoppen und transkribieren', cancel: 'Abbrechen', close: 'Schließen', discard: 'Text verwerfen',
    discardAudio: 'Aufnahme verwerfen', cloud: 'Cloud', requesting: 'Mikrofon wird verbunden…', recording: 'Aufnahme läuft',
    transcribing: 'Transkription läuft…', waking: 'Wird aktiviert…', review: 'Einfügeposition prüfen', insert: 'Einfügen',
    truncate: 'Gekürzt einfügen', copy: 'Alles kopieren', overflow: '{count} Zeichen zu viel', settings: 'Spracheingabe',
    retry: 'Transkription wiederholen', restart: 'Neu aufnehmen', failed: 'Transkription fehlgeschlagen. Aufnahme behalten',
    unavailable: 'Aufnahme nicht verfügbar', deviceMissing: 'Mikrofon nicht verfügbar', permission: 'Mikrofonzugriff erlauben',
    empty: 'Keine Sprache erkannt', interrupted: 'Aufnahme unterbrochen', tooLarge: 'Aufnahme ungültig oder zu lang',
    notReady: 'Spracheingabe nicht bereit', disconnected: 'Sprachdienst getrennt',
  },
  es: {
    start: 'Iniciar dictado', stop: 'Detener y transcribir', cancel: 'Cancelar', close: 'Cerrar', discard: 'Descartar texto',
    discardAudio: 'Descartar grabación', cloud: 'Nube', requesting: 'Conectando el micrófono…', recording: 'Grabando',
    transcribing: 'Transcribiendo…', waking: 'Activando…', review: 'Confirma dónde insertar', insert: 'Insertar',
    truncate: 'Insertar recorte', copy: 'Copiar todo', overflow: 'Sobran {count} caracteres', settings: 'Ajustes de voz',
    retry: 'Reintentar transcripción', restart: 'Volver a grabar', failed: 'Falló la transcripción. Grabación conservada',
    unavailable: 'No se puede grabar', deviceMissing: 'Micrófono no disponible', permission: 'Permite el acceso al micrófono',
    empty: 'No se detectó voz', interrupted: 'Grabación interrumpida', tooLarge: 'Grabación no válida o demasiado larga',
    notReady: 'La entrada de voz no está lista', disconnected: 'Servicio de voz desconectado',
  },
  fr: {
    start: 'Démarrer la dictée', stop: 'Arrêter et transcrire', cancel: 'Annuler', close: 'Fermer', discard: 'Supprimer le texte',
    discardAudio: 'Supprimer l’enregistrement', cloud: 'Cloud', requesting: 'Connexion au micro…', recording: 'Enregistrement',
    transcribing: 'Transcription…', waking: 'Activation…', review: 'Vérifier le point d’insertion', insert: 'Insérer',
    truncate: 'Insérer un extrait', copy: 'Tout copier', overflow: '{count} caractères en trop', settings: 'Réglages vocaux',
    retry: 'Réessayer la transcription', restart: 'Réenregistrer', failed: 'Échec de la transcription. Enregistrement conservé',
    unavailable: 'Enregistrement indisponible', deviceMissing: 'Micro indisponible', permission: 'Autorisez l’accès au micro',
    empty: 'Aucune voix détectée', interrupted: 'Enregistrement interrompu', tooLarge: 'Enregistrement invalide ou trop long',
    notReady: 'Saisie vocale non prête', disconnected: 'Service vocal déconnecté',
  },
  pt: {
    start: 'Iniciar ditado', stop: 'Parar e transcrever', cancel: 'Cancelar', close: 'Fechar', discard: 'Descartar texto',
    discardAudio: 'Descartar gravação', cloud: 'Nuvem', requesting: 'Conectando ao microfone…', recording: 'Gravando',
    transcribing: 'Transcrevendo…', waking: 'Ativando…', review: 'Confirme onde inserir', insert: 'Inserir',
    truncate: 'Inserir trecho', copy: 'Copiar tudo', overflow: '{count} caracteres em excesso', settings: 'Ajustes de voz',
    retry: 'Repetir transcrição', restart: 'Gravar novamente', failed: 'Falha na transcrição. Gravação mantida',
    unavailable: 'Gravação indisponível', deviceMissing: 'Microfone indisponível', permission: 'Permita o acesso ao microfone',
    empty: 'Nenhuma fala detectada', interrupted: 'Gravação interrompida', tooLarge: 'Gravação inválida ou muito longa',
    notReady: 'Entrada de voz não está pronta', disconnected: 'Serviço de voz desconectado',
  },
  ru: {
    start: 'Начать диктовку', stop: 'Остановить и расшифровать', cancel: 'Отмена', close: 'Закрыть', discard: 'Удалить текст',
    discardAudio: 'Удалить запись', cloud: 'Облако', requesting: 'Подключение микрофона…', recording: 'Идёт запись',
    transcribing: 'Распознавание…', waking: 'Запуск…', review: 'Проверьте место вставки', insert: 'Вставить',
    truncate: 'Вставить часть', copy: 'Копировать всё', overflow: 'Превышение на {count} зн.', settings: 'Настройки голоса',
    retry: 'Повторить распознавание', restart: 'Записать заново', failed: 'Сбой распознавания. Запись сохранена',
    unavailable: 'Запись недоступна', deviceMissing: 'Микрофон недоступен', permission: 'Разрешите доступ к микрофону',
    empty: 'Речь не обнаружена', interrupted: 'Запись прервана', tooLarge: 'Запись повреждена или слишком длинная',
    notReady: 'Голосовой ввод не готов', disconnected: 'Служба распознавания недоступна',
  },
}

const cache = new Map<string, Readonly<VoiceMessages>>()

export function voiceMessages(locale: string): Readonly<VoiceMessages> {
  const language = locale.toLowerCase().split(/[-_]/)[0]
  const key = Object.hasOwn(baseMessages, language) ? language : 'en'
  let value = cache.get(key)
  if (!value) {
    value = { ...refinementMessages(key), ...baseMessages[key] }
    cache.set(key, value)
  }
  return value
}
