<template>
  <q-card flat bordered class="ah-approval">
    <q-card-section class="q-pb-xs">
      <div class="row items-center no-wrap q-gutter-x-sm">
        <q-icon :name="isQuestion ? 'help' : isPlan ? 'checklist' : 'lock'" color="orange" />
        <div class="col">
          <div class="text-weight-medium">{{ isQuestion ? 'Claude has a question' : isPlan ? 'Approve the plan?' : `Allow ${prettyTool(approval.toolName)}?` }}</div>
          <div v-if="showChat" class="text-caption text-primary cursor-pointer" @click="go(`#/chat/${approval.chatId}`)">{{ chatById(approval.chatId)?.title || 'Open chat' }}</div>
        </div>
      </div>
      <div v-if="approval.reason" class="text-caption text-grey q-mt-xs">{{ approval.reason }}</div>
    </q-card-section>

    <q-card-section class="q-pt-xs">
      <template v-if="isQuestion">
        <div v-for="q in input.questions" :key="q.question" class="q-mb-sm">
          <div class="text-body2 q-mb-xs">{{ q.question }}</div>
          <q-option-group v-if="q.multiSelect" v-model="multi[q.question]" type="checkbox" :options="q.options.map(o => ({ label: o.label, value: o.label }))" dense />
          <q-option-group v-else v-model="answers[q.question]" :options="q.options.map(o => ({ label: o.label, value: o.label }))" dense />
          <q-input v-model="other[q.question]" dense outlined placeholder="Or type your own answer" class="q-mt-xs" />
        </div>
      </template>
      <div v-else-if="isPlan" class="ah-md ah-surface q-pa-sm rounded-borders" style="max-height: 50vh; overflow: auto" v-html="planHtml" />
      <template v-else>
        <div v-if="input.description" class="text-caption q-mb-xs">{{ input.description }}</div>
        <div v-if="input.file_path" class="text-caption q-mb-xs" style="word-break: break-all">{{ input.file_path }}</div>
        <pre class="ah-pre">{{ preview }}</pre>
        <div v-if="approval.blockedPath" class="text-caption text-orange q-mt-xs">Outside the project: {{ approval.blockedPath }}</div>
      </template>
      <q-input v-if="denying" v-model="message" dense outlined autofocus class="q-mt-sm" placeholder="Tell Claude why, or what to do instead (optional)" />
    </q-card-section>

    <q-card-actions align="right" class="q-pt-none">
      <template v-if="denying">
        <q-btn flat no-caps label="Back" @click="denying = false" />
        <q-btn color="negative" no-caps label="Deny" :loading="busy" @click="decide('deny')" />
      </template>
      <template v-else>
        <q-btn flat no-caps color="negative" :label="isQuestion ? 'Skip' : isPlan ? 'Keep planning' : 'Deny'" @click="denying = true" />
        <q-btn v-if="approval.canAlways && !isQuestion && !isPlan" flat no-caps label="Always allow" :loading="busy" @click="decide('always')" />
        <q-btn color="primary" no-caps :label="isQuestion ? 'Answer' : isPlan ? 'Approve plan' : 'Allow'" :disable="isQuestion && !allAnswered" :loading="busy" @click="decide('allow')" />
      </template>
    </q-card-actions>
  </q-card>
</template>

<script setup>
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { useQuasar } from 'quasar'
import { computed, reactive, ref } from 'vue'
import { api, chatById, go, prettyTool } from '../store.js'

const props = defineProps({ approval: { type: Object, required: true }, showChat: Boolean })
const $q = useQuasar()
const busy = ref(false)
const denying = ref(false)
const message = ref('')
const answers = reactive({})
const multi = reactive({})
const other = reactive({})

const input = computed(() => props.approval.input || {})
const isQuestion = computed(() => props.approval.toolName === 'AskUserQuestion' && Array.isArray(input.value.questions))
const isPlan = computed(() => props.approval.toolName === 'ExitPlanMode')
for (const q of input.value.questions || []) if (q.multiSelect) multi[q.question] = []
const planHtml = computed(() => DOMPurify.sanitize(marked.parse(input.value.plan || '_No plan text_')))

const preview = computed(() => {
  const i = input.value
  if (typeof i.command === 'string') return `$ ${i.command}`
  if (typeof i.old_string === 'string') return `- ${i.old_string.slice(0, 1500)}\n+ ${String(i.new_string).slice(0, 1500)}`
  if (typeof i.content === 'string') return i.content.slice(0, 3000)
  return JSON.stringify(i, null, 2).slice(0, 4000)
})

const answerFor = q => other[q.question]?.trim() || (q.multiSelect ? (multi[q.question] || []).join(', ') : answers[q.question])
const allAnswered = computed(() => input.value.questions?.every(q => answerFor(q)))

async function decide (decision) {
  busy.value = true
  try {
    const body = { decision }
    if (decision === 'deny' && message.value.trim()) body.message = message.value.trim()
    if (decision !== 'deny' && isQuestion.value) body.answers = Object.fromEntries(input.value.questions.map(q => [q.question, answerFor(q)]))
    await api(`/api/approvals/${props.approval.id}`, { method: 'POST', body })
  } catch (e) {
    $q.notify({ type: 'negative', message: e.message })
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.ah-approval { border-radius: var(--ah-radius); border-color: var(--ah-border); border-left: 4px solid var(--q-warning); background: var(--ah-card); box-shadow: var(--ah-shadow); }
</style>
