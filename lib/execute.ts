import type { RunFunction, ProcessingContext } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'

type DatasetRef = { id: string, title: string }

/**
 * True when an interruption is requested for this processing.
 * This is set by the `stop` function, which is called when the processing is stopped.
 */
let shouldBeStopped = false

export const run: RunFunction<ProcessingConfig> = async (context) => {
  const { processingConfig, log } = context
  await log.step('Starting processing')
  await log.info('Context (log in extra)', context)

  if (processingConfig.manyLogs) await generateManyLogs(context)
  if (shouldBeStopped) return

  if (processingConfig.delay) await applyDelay(context)
  if (shouldBeStopped) return

  if (processingConfig.throwError) {
    throw new Error('Intentional error during processing execution')
  }

  await sendTestMail(context)
  if (shouldBeStopped) return

  const datasets = await resolveDatasets(context)
  if (shouldBeStopped) return

  await testLogProgress(context)
  if (shouldBeStopped) return

  for (const dataset of datasets) {
    await addLine(context, dataset.id)
  }

  if (processingConfig.deleteOnComplete) return { deleteOnComplete: true as const }
}

/**
 * Sets `shouldBeStopped = true` to indicate that the processing should be stopped.
 * The `run` function checks the `shouldBeStopped` variable to stop the processing gracefully.
 */
export const stop: () => Promise<void> = async () => { shouldBeStopped = true }

/**
 * Utility function to test that the processing correctly handles interruption.
 *
 * When a processing is shouldBeStopped:
 * - The `stop` function is called (sets `shouldBeStopped = true`)
 * - If `ignoreStop` is false: this function detects the stop and returns early (graceful stop)
 * - If `ignoreStop` is true: this function continues running, but the processing should still
 *   be killed by processings after a timeout if the run doesn't finish by itself
 */
const applyDelay = async ({ processingConfig, log }: ProcessingContext<ProcessingConfig>) => {
  await log.step('Applying delay')
  await log.info(`Pausing for ${processingConfig.delay} second(s) ...`)

  for (let i = 0; i < (processingConfig.delay || 0); i++) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    if (shouldBeStopped && !processingConfig.ignoreStop) {
      return await log.warning('Gracefully interrupted during wait')
    }
  }
}

/**
 * Emits a large number of log lines, spread over several steps, to exercise the
 * run log's stick-to-bottom autoscroll. Each new step collapses the previous one
 * in the UI (the log shrinks), which is exactly the case that used to break
 * following — useful to check there is no regression.
 */
const generateManyLogs = async ({ log }: ProcessingContext<ProcessingConfig>) => {
  const steps = 4
  const linesPerStep = 80
  for (let s = 1; s <= steps; s++) {
    await log.step(`Generating logs — batch ${s}/${steps} (auto-scroll test)`)
    for (let i = 1; i <= linesPerStep; i++) {
      if (shouldBeStopped) return
      await log.info(`Batch ${s} — log line ${i}/${linesPerStep}: lorem ipsum dolor sit amet, consectetur adipiscing elit`)
      await new Promise(resolve => setTimeout(resolve, 40))
    }
  }
}

/**
 * Sends a test email if the configuration provides it (`email.from` and `email.to` fields filled in).
 */
const sendTestMail = async ({ processingConfig, log, sendMail }: ProcessingContext<ProcessingConfig>) => {
  if (!processingConfig.email?.to || !processingConfig.email?.from) return
  await log.step('Sending test email')
  const mail = {
    from: processingConfig.email.from,
    to: processingConfig.email.to,
    subject: 'Hello world processing !',
    text: 'A test email',
    attachments: [{ filename: 'test.txt', content: 'A test attachment' }]
  }
  await log.info('Mail content: ' + JSON.stringify(mail))
  // @ts-ignore they are maybe an types error in the lib-common-types
  await sendMail(mail)
}

/**
 * Creates or checks datasets according to the current config.
 * - In 'create' mode, creates 1 dataset (or 3 if `multipleDatasets` is true) and patches the
 *   config to switch to 'update' with the right `dataset` or `datasets` field populated, and
 *   the unused counterpart explicitly cleared for consistency.
 * - In 'update' mode, verifies that each configured dataset exists.
 */
const resolveDatasets = async (context: ProcessingContext<ProcessingConfig>): Promise<DatasetRef[]> => {
  const { processingConfig, patchConfig } = context

  if (processingConfig.datasetMode === 'create') {
    const baseTitle = processingConfig.datasetTitle as string
    if (processingConfig.multipleDatasets) {
      const created: DatasetRef[] = []
      for (let i = 0; i < 3; i++) {
        created.push(await createDataset(context, `${baseTitle} ${i + 1}`))
      }
      await patchConfig({ datasetMode: 'update', datasets: created, dataset: undefined } as any)
      return created
    } else {
      const dataset = await createDataset(context, baseTitle)
      await patchConfig({ datasetMode: 'update', dataset, datasets: undefined } as any)
      return [dataset]
    }
  }

  if (processingConfig.datasetMode === 'update') {
    if (processingConfig.multipleDatasets) {
      const refs = (processingConfig.datasets ?? []) as DatasetRef[]
      const result: DatasetRef[] = []
      for (const ref of refs) {
        result.push(await checkDataset(context, ref))
      }
      return result
    } else {
      return [await checkDataset(context, processingConfig.dataset as DatasetRef)]
    }
  }

  return []
}

/**
 * Creates a new REST dataset with the given title.
 */
const createDataset = async (
  { processingConfig, secrets, processingId, axios, log }: ProcessingContext<ProcessingConfig>,
  title: string
): Promise<DatasetRef> => {
  await log.step(`Creating dataset "${title}"`)
  const dataset = (await axios.post('api/v1/datasets', {
    title,
    description: secrets?.secretField ?? processingConfig.secretField ?? '',
    isRest: true,
    schema: [{ key: 'message', type: 'string' }],
    extras: { processingId }
  })).data
  await log.info(`Dataset created, id="${dataset.id}", title="${dataset.title}"`)
  return { id: dataset.id, title: dataset.title }
}

/**
 * Checks that a dataset exists and returns its info.
 * Updates its description with the secret if it has changed.
 */
const checkDataset = async (
  { secrets, axios, log }: ProcessingContext<ProcessingConfig>,
  ref: DatasetRef
): Promise<DatasetRef> => {
  await log.step(`Checking dataset "${ref.title || ref.id}"`)
  const dataset = (await axios.get(`api/v1/datasets/${ref.id}`)).data
  if (!dataset) throw new Error(`Dataset not found, id="${ref.id}"`)
  await log.info(`Dataset exists, id="${dataset.id}", title="${dataset.title}"`)
  if (secrets?.secretField) {
    await log.step('Updating secret')
    await axios.patch(`api/v1/datasets/${dataset.id}`, { description: secrets.secretField })
  }
  return { id: dataset.id, title: dataset.title }
}

/**
 * Tests the progress log system by simulating a long task over 100 steps.
 */
const testLogProgress = async ({ log }: ProcessingContext<ProcessingConfig>) => {
  await log.task('Task with progress')
  await log.progress('Task with progress', 0, 100)
  await new Promise(resolve => setTimeout(resolve, 2000))
  for (let i = 0; i < 100; i++) {
    if (shouldBeStopped) return
    await new Promise(resolve => setTimeout(resolve, 100))
    await log.progress('Task with progress', i + 1, 100)
  }
}

/**
 * Adds or updates the welcome line in the dataset.
 */
const addLine = async ({ pluginConfig, processingConfig, axios, log, ws }: ProcessingContext<ProcessingConfig>, datasetId: string) => {
  await log.step(`Writing welcome message in ${datasetId}`)
  await axios.put(`api/v1/datasets/${datasetId}/lines/hello`, {
    message: pluginConfig.pluginMessage + ' ' + processingConfig.message
  })
  await log.info('1 data line written')
  await ws.waitForJournal(datasetId, 'finalize-end')
}
