import JSZip from 'jszip'
import { fetchConversation, getCurrentChatId, processConversation } from '../api'
import i18n from '../i18n'
import { checkIfConversationStarted } from '../page'
import { checkIfTemporaryChatIsExportable } from '../temporaryChat'
import { convertToOoba, convertToTavern } from '../utils/conversion'
import { buildJsonBatchFileName, buildZipFileName, createProjectFolderResolver, downloadFile, getFileNameWithFormat, reserveZipPath } from '../utils/download'
import type { ApiConversationWithId } from '../api'
import type { ExportMeta } from '../ui/SettingContext'
import type { PartInfo } from '../utils/download'

export async function exportToJson(fileNameFormat: string) {
    if (!checkIfConversationStarted()) {
        alert(i18n.t('Please start a conversation first'))
        return false
    }

    if (!checkIfTemporaryChatIsExportable()) {
        alert(i18n.t('Temporary chat could not be captured'))
        return false
    }

    const chatId = await getCurrentChatId()
    const rawConversation = await fetchConversation(chatId, false)
    const conversation = processConversation(rawConversation)

    const fileName = getFileNameWithFormat(fileNameFormat, 'json', { title: conversation.title, chatId })
    /**
     * The official format is just an array of the API response.
     */
    const content = conversationToJson([rawConversation])
    downloadFile(fileName, 'application/json', content)

    return true
}

export async function exportToTavern(fileNameFormat: string) {
    if (!checkIfConversationStarted()) {
        alert(i18n.t('Please start a conversation first'))
        return false
    }

    if (!checkIfTemporaryChatIsExportable()) {
        alert(i18n.t('Temporary chat could not be captured'))
        return false
    }

    const chatId = await getCurrentChatId()
    const rawConversation = await fetchConversation(chatId, false)
    const conversation = processConversation(rawConversation)

    const fileName = getFileNameWithFormat(`${fileNameFormat}.tavern`, 'jsonl', { title: conversation.title, chatId })
    const content = convertToTavern(conversation)
    downloadFile(fileName, 'application/json-lines', content)

    return true
}

export async function exportToOoba(fileNameFormat: string) {
    if (!checkIfConversationStarted()) {
        alert(i18n.t('Please start a conversation first'))
        return false
    }

    if (!checkIfTemporaryChatIsExportable()) {
        alert(i18n.t('Temporary chat could not be captured'))
        return false
    }

    const chatId = await getCurrentChatId()
    const rawConversation = await fetchConversation(chatId, false)
    const conversation = processConversation(rawConversation)

    const fileName = getFileNameWithFormat(`${fileNameFormat}.ooba`, 'json', { title: conversation.title, chatId })
    const content = convertToOoba(conversation)
    downloadFile(fileName, 'application/json', content)

    return true
}

/**
 * Writes one flat array, deliberately without per-project folders: this format
 * is meant to stay byte-compatible with OpenAI's own `conversations.json` so it
 * can be re-imported here and elsewhere. Pick "JSON (ZIP)" for a foldered export.
 */
export async function exportAllToOfficialJson(_fileNameFormat: string, apiConversations: ApiConversationWithId[], _metaList?: ExportMeta[], projectName?: string, partIndex?: number, totalParts?: number) {
    const partInfo: PartInfo | undefined = (partIndex != null && totalParts != null)
        ? { part: partIndex, total: totalParts }
        : undefined
    const content = conversationToJson(apiConversations)
    downloadFile(buildJsonBatchFileName(projectName, partInfo), 'application/json', content)

    return true
}

export async function exportAllToJson(fileNameFormat: string, apiConversations: ApiConversationWithId[], _metaList?: ExportMeta[], projectName?: string, partIndex?: number, totalParts?: number) {
    const zip = new JSZip()
    const takenPaths = new Map<string, number>()
    const resolveFolder = createProjectFolderResolver()
    const conversations = apiConversations.map(x => ({
        conversation: processConversation(x),
        rawConversation: x,
    }))
    conversations.forEach(({ conversation, rawConversation }) => {
        const fileName = getFileNameWithFormat(fileNameFormat, 'json', {
            title: conversation.title,
            chatId: conversation.id,
            createTime: conversation.createTime,
            updateTime: conversation.updateTime,
        })
        const folder = resolveFolder(conversation.projectId, conversation.projectName)
        const content = conversationToJson(rawConversation)
        zip.file(reserveZipPath(takenPaths, folder, fileName, 'json'), content)
    })

    const blob = await zip.generateAsync({
        type: 'blob',
        compression: 'DEFLATE',
        compressionOptions: {
            level: 9,
        },
    })
    const partInfo: PartInfo | undefined = (partIndex != null && totalParts != null)
        ? { part: partIndex, total: totalParts }
        : undefined
    downloadFile(buildZipFileName('json', projectName, partInfo), 'application/zip', blob)

    return true
}

/**
 * `projectId`/`projectName` are our own annotations, transplanted from the list
 * item so exports can group by project. They are not part of ChatGPT's payload
 * and must not leak into the JSON output, which is meant to round-trip against
 * OpenAI's `conversations.json`.
 */
function stripAnnotation({ projectId: _projectId, projectName: _projectName, ...rest }: ApiConversationWithId) {
    return rest
}

function conversationToJson(conversation: ApiConversationWithId | ApiConversationWithId[]) {
    return JSON.stringify(
        Array.isArray(conversation) ? conversation.map(stripAnnotation) : stripAnnotation(conversation),
    )
}
