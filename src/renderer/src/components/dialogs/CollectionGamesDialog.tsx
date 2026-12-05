import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { CoverArt } from '@renderer/components/game/CoverArt'
import { Button } from '@renderer/components/ui/Button'
import { Dialog, DialogActions, DialogBody } from '@renderer/components/ui/Dialog'
import { Icon } from '@renderer/components/ui/Icon'
import { cx } from '@renderer/lib/cx'
import { useAppStore } from '@renderer/state/appStore'
import { useVisibleGames } from '@renderer/state/hooks'

type FilterTab = 'all' | 'selected' | 'favorites' | 'unselected'

export function CollectionGamesDialog() {
  const open = useAppStore((state) => state.dialog?.type === 'collection-games')
  const initialCollectionId = useAppStore((state) =>
    state.dialog?.type === 'collection-games' ? state.dialog.collectionId : null
  )
  const collections = useAppStore((state) => state.collections)
  const closeDialog = useAppStore((state) => state.closeDialog)
  const close = (): void => closeDialog('collection-games')

  const lockedCollection = initialCollectionId
    ? collections.find((c) => c.id === initialCollectionId)
    : undefined

  return (
    <Dialog
      open={open}
      onClose={close}
      title={lockedCollection ? `Manage games in “${lockedCollection.name}”` : 'Add to collections'}
      description={
        lockedCollection
          ? 'Check or uncheck visual novels to update this collection all at once.'
          : 'Choose a collection (or create one) and select multiple visual novels at once.'
      }
      wide
    >
      {open && (
        <CollectionGamesBody
          key={initialCollectionId ?? 'bulk-picker'}
          initialCollectionId={initialCollectionId}
          onClose={close}
        />
      )}
    </Dialog>
  )
}

function CollectionGamesBody({
  initialCollectionId,
  onClose
}: {
  initialCollectionId: string | null
  onClose: () => void
}) {
  const visibleGames = useVisibleGames()
  const collections = useAppStore((state) => state.collections)
  const createCollection = useAppStore((state) => state.createCollection)
  const setCollectionGames = useAppStore((state) => state.setCollectionGames)

  const [targetId, setTargetId] = useState<string>(
    () => initialCollectionId ?? collections[0]?.id ?? ''
  )
  const activeCollection = useMemo(
    () => collections.find((c) => c.id === targetId) ?? null,
    [collections, targetId]
  )

  const visibleIdSet = useMemo(() => new Set(visibleGames.map((g) => g.id)), [visibleGames])

  // Track the selected set among visible games (hidden restricted games in the collection are preserved on save)
  const [selected, setSelected] = useState<Set<string>>(() => {
    const col = collections.find((c) => c.id === (initialCollectionId ?? collections[0]?.id ?? ''))
    return new Set((col?.gameIds ?? []).filter((id) => visibleIdSet.has(id)))
  })

  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterTab>('all')
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const prevTargetIdRef = useRef<string>(targetId)

  // Reconcile targetId if the current collection was removed or the first collection was just created
  useEffect(() => {
    if (initialCollectionId) return
    if (targetId && collections.some((c) => c.id === targetId)) return
    const fallback = collections[0]?.id ?? ''
    if (fallback !== targetId) setTargetId(fallback)
  }, [initialCollectionId, collections, targetId])

  // Reset selection only when the target collection actually changes (never on unrelated library reloads)
  useEffect(() => {
    if (prevTargetIdRef.current === targetId) return
    prevTargetIdRef.current = targetId
    const col = collections.find((c) => c.id === targetId)
    setSelected(new Set((col?.gameIds ?? []).filter((id) => visibleIdSet.has(id))))
  }, [targetId, collections, visibleIdSet])

  const initialVisibleSet = useMemo(
    () => new Set((activeCollection?.gameIds ?? []).filter((id) => visibleIdSet.has(id))),
    [activeCollection, visibleIdSet]
  )

  const filteredGames = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return visibleGames
      .filter((game) => {
        if (filter === 'selected' && !selected.has(game.id)) return false
        if (filter === 'unselected' && selected.has(game.id)) return false
        if (filter === 'favorites' && !game.favorite) return false
        if (!needle) return true
        return (
          game.title.toLowerCase().includes(needle) ||
          (game.originalTitle?.toLowerCase().includes(needle) ?? false) ||
          (game.developer?.toLowerCase().includes(needle) ?? false) ||
          game.genres.some((g) => g.toLowerCase().includes(needle)) ||
          game.tags.some((t) => t.toLowerCase().includes(needle))
        )
      })
      .sort((a, b) => a.title.localeCompare(b.title))
  }, [visibleGames, filter, selected, query])

  const diff = useMemo(() => {
    let added = 0
    let removed = 0
    for (const id of selected) {
      if (!initialVisibleSet.has(id)) added++
    }
    for (const id of initialVisibleSet) {
      if (!selected.has(id)) removed++
    }
    return { added, removed }
  }, [selected, initialVisibleSet])

  const toggleGame = (gameId: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(gameId)) next.delete(gameId)
      else next.add(gameId)
      return next
    })
  }

  const selectAllShown = (): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const game of filteredGames) next.add(game.id)
      return next
    })
  }

  const clearAllShown = (): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const game of filteredGames) next.delete(game.id)
      return next
    })
  }

  async function handleQuickCreate(event: FormEvent): Promise<void> {
    event.preventDefault()
    const clean = newName.trim()
    if (!clean || creating) return
    setCreating(true)
    const created = await createCollection({ name: clean })
    setCreating(false)
    if (created) {
      setTargetId(created.id)
      setNewName('')
    }
  }

  async function handleSave(): Promise<void> {
    if (!activeCollection || saving) return
    setSaving(true)
    // Preserve any hidden (e.g. restricted) entries that are already in this collection
    const hiddenPreserved = activeCollection.gameIds.filter((id) => !visibleIdSet.has(id))
    const finalIds = [...hiddenPreserved, ...selected]
    const ok = await setCollectionGames(activeCollection.id, finalIds)
    setSaving(false)
    if (ok) onClose()
  }

  const allShownSelected =
    filteredGames.length > 0 && filteredGames.every((game) => selected.has(game.id))

  return (
    <>
      <DialogBody>
        {/* Target collection picker when launched in general bulk mode */}
        {!initialCollectionId && (
          <div className="bulk-col__target">
            {collections.length > 0 && (
              <label className="field bulk-col__select-field">
                <span className="field__label">Target collection</span>
                <select
                  className="input"
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                >
                  {collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.gameIds.length})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <form className="inline-form bulk-col__create-form" onSubmit={(e) => void handleQuickCreate(e)}>
              <input
                className="input"
                placeholder="Or create a new collection…"
                aria-label="New collection name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
              <Button type="submit" nav={false} disabled={!newName.trim() || creating}>
                Create
              </Button>
            </form>
          </div>
        )}

        {/* Search + filter pills + bulk select actions */}
        <div className="bulk-col__toolbar">
          <div className="bulk-col__search">
            <Icon name="search" size={16} />
            <input
              type="search"
              className="bulk-col__search-input"
              placeholder="Filter visual novels by title, studio, genre, or tag…"
              aria-label="Filter visual novels"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div className="bulk-col__filters">
            <div role="tablist" aria-label="Filter games" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' }}>
              {(
                [
                  ['all', `All (${visibleGames.length})`],
                  ['selected', `Selected (${selected.size})`],
                  ['favorites', 'Favorites'],
                  ['unselected', 'Not in collection']
                ] as Array<[FilterTab, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filter === id}
                  className={cx('bulk-col__pill', filter === id && 'is-active')}
                  onClick={() => setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="bulk-col__bulk-btns">
              <Button
                size="sm"
                variant="ghost"
                nav={false}
                disabled={!activeCollection || filteredGames.length === 0 || allShownSelected}
                onClick={selectAllShown}
              >
                Select all shown
              </Button>
              <Button
                size="sm"
                variant="ghost"
                nav={false}
                disabled={!activeCollection || filteredGames.length === 0 || !filteredGames.some((g) => selected.has(g.id))}
                onClick={clearAllShown}
              >
                Clear shown
              </Button>
            </div>
          </div>
        </div>

        {/* Visual novel checklist */}
        {visibleGames.length === 0 ? (
          <p className="dialog__empty">Your library has no visible visual novels yet.</p>
        ) : filteredGames.length === 0 ? (
          <p className="dialog__empty">No visual novels match that filter.</p>
        ) : (
          <ul className="bulk-col__list" role="list">
            {filteredGames.map((game) => {
              const checked = selected.has(game.id)
              return (
                <li key={game.id}>
                  <label className={cx('bulk-col__row', checked && 'is-selected')}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!activeCollection}
                      onChange={() => toggleGame(game.id)}
                    />
                    <span className="bulk-col__thumb">
                      <CoverArt src={game.coverUrl} fallback={game.coverFallbackUrl} />
                    </span>
                    <span className="bulk-col__info">
                      <span className="bulk-col__title">{game.title}</span>
                      <span className="bulk-col__meta">
                        {[game.developer, game.releaseDate ? game.releaseDate.slice(0, 4) : null]
                          .filter(Boolean)
                          .join(' · ') || 'Visual Novel'}
                      </span>
                    </span>
                    {game.favorite && (
                      <span className="bulk-col__fav" aria-label="Favorite">
                        <Icon name="heartFilled" size={14} />
                      </span>
                    )}
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </DialogBody>

      <DialogActions>
        <span className="bulk-col__summary" aria-live="polite">
          {activeCollection ? (
            <>
              <strong>{selected.size}</strong> selected
              {(diff.added > 0 || diff.removed > 0) && (
                <span className="bulk-col__diff">
                  {' '}
                  (
                  {[
                    diff.added > 0 ? `+${diff.added} added` : null,
                    diff.removed > 0 ? `-${diff.removed} removed` : null
                  ]
                    .filter(Boolean)
                    .join(', ')}
                  )
                </span>
              )}
            </>
          ) : (
            'Create or choose a collection first'
          )}
        </span>
        <Button variant="ghost" nav={false} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          nav={false}
          disabled={!activeCollection || saving}
          onClick={() => void handleSave()}
        >
          {saving ? 'Saving…' : 'Save collection'}
        </Button>
      </DialogActions>
    </>
  )
}
