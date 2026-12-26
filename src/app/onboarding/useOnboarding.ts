'use client'

import { useState, type Dispatch, type SetStateAction } from 'react'
import { useSearchParams } from 'next/navigation'
import {
  normalizeSecondaryActivityIds,
  resolveBusinessSelection,
  type BusinessActivityDefinition,
  type BusinessActivityId,
  type BusinessProfile,
  type BusinessProfileConfig,
} from '@/lib/catalog-context'
import { formatSiretInput, type OrganizationFieldErrors } from '@/lib/validations/organization'
import { ONBOARDING_ERRORS, PRIORITY_FAMILIES, hasErrors, initialStepForError, validateCompany, validateContact } from './onboardingModel'
import type { OnboardingStep } from './onboardingModel'

export type OnboardingInput = {
  initialEmail: string | null
  selfService: boolean
}

export type OnboardingState = {
  /** Adresse du compte : l'action serveur la demande. */
  email: string
  step: OnboardingStep
  setStep: Dispatch<SetStateAction<OnboardingStep>>
  errorMsg: string | null
  companyName: string
  changeCompanyName: (value: string) => void
  selectedActivity: BusinessActivityId | ''
  selectedSecondaryActivities: BusinessActivityId[]
  selectActivity: (activityId: BusinessActivityId) => void
  showSecondaryActivities: Partial<Record<BusinessProfile, boolean>>
  setShowSecondaryActivities: Dispatch<SetStateAction<Partial<Record<BusinessProfile, boolean>>>>
  setShowOtherActivities: Dispatch<SetStateAction<boolean>>
  pickerShowsAll: boolean
  resolvedSelection: { activity: BusinessActivityDefinition; businessProfile: BusinessProfile; sectorLabel: string; profileConfig: BusinessProfileConfig } | null
  siret: string
  changeSiret: (value: string) => void
  fieldErrors: OrganizationFieldErrors
  validateProfile: () => boolean
  selfService: boolean
  codeInput: string
  setCodeInput: Dispatch<SetStateAction<string>>
}

export function useOnboarding({ initialEmail, selfService }: OnboardingInput): OnboardingState {
  const searchParams = useSearchParams()
  const errorKey = searchParams.get('error')
  const errorMsg = errorKey ? ONBOARDING_ERRORS[errorKey] ?? null : null

  const [step, setStep] = useState<OnboardingStep>(initialStepForError(errorKey))
  const [companyName, setCompanyName] = useState('')
  const [selectedActivity, setSelectedActivity] = useState<BusinessActivityId | ''>('')
  const [selectedSecondaryActivities, setSelectedSecondaryActivities] = useState<BusinessActivityId[]>([])
  const [showSecondaryActivities, setShowSecondaryActivities] = useState<Partial<Record<BusinessProfile, boolean>>>({})
  const [showOtherActivities, setShowOtherActivities] = useState(false)
  const [siret, setSiret] = useState('')
  const [fieldErrors, setFieldErrors] = useState<OrganizationFieldErrors>({})
  const [codeInput, setCodeInput] = useState('')

  const resolvedSelection = selectedActivity ? resolveBusinessSelection({ activityId: selectedActivity }) : null
  const pickerShowsAll = showOtherActivities
    || Boolean(selectedActivity && !PRIORITY_FAMILIES.some(family => family.activityIds.includes(selectedActivity)))

  function clearFieldError(field: keyof OrganizationFieldErrors) {
    setFieldErrors(previous => {
      if (!(field in previous)) return previous
      const next = { ...previous }
      delete next[field]
      return next
    })
  }

  function selectActivity(activityId: BusinessActivityId) {
    setSelectedActivity(activityId)
    setSelectedSecondaryActivities(previous => normalizeSecondaryActivityIds(previous, activityId))
    clearFieldError('name')
  }

  function changeCompanyName(value: string) {
    setCompanyName(value)
    clearFieldError('name')
  }

  function changeSiret(value: string) {
    setSiret(formatSiretInput(value))
    clearFieldError('siret')
  }

  function validateProfile() {
    const errors = {
      ...validateCompany({ companyName, activity: selectedActivity }),
      ...validateContact({ email: initialEmail ?? '', siret, selfService }),
    }
    setFieldErrors(errors)
    return !hasErrors(errors)
  }

  return {
    email: initialEmail ?? '',
    step,
    setStep,
    errorMsg,
    companyName,
    changeCompanyName,
    selectedActivity,
    selectedSecondaryActivities,
    selectActivity,
    showSecondaryActivities,
    setShowSecondaryActivities,
    setShowOtherActivities,
    pickerShowsAll,
    resolvedSelection,
    siret,
    changeSiret,
    fieldErrors,
    validateProfile,
    selfService,
    codeInput,
    setCodeInput,
  }
}
