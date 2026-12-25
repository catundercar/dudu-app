import { useEffect, useLayoutEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CircleDot, Server, Tag, X } from 'lucide-react';
import { hasRemoteProjectMachines, t, type SidebarPmRow } from '../../domain';
import {
  filterProjectsByTag, groupProjectsByTag, normalizeTags, projectTagOptions,
} from '../../domain/projectTags';
import { useApp } from '../../state/AppContext';
import { useMobileKeyboard } from '../mobile/useMobileKeyboard';
import { Button, CollapsibleGroupHeader, Input, ModalShell } from '../ui';
import styles from './ProjectTags.module.css';

const modes = [
  { id: 'status', icon: CircleDot, label: 'projectGroupByStatus' },
  { id: 'machine', icon: Server, label: 'projectGroupByMachine' },
  { id: 'tag', icon: Tag, label: 'projectGroupByTag' },
] as const;

/** Options come from the full active list, even when the mobile inbox filter has no matches. */
export function useProjectTagList(
  surface: 'sidebar' | 'mobile',
  rows: SidebarPmRow[],
  visibleRows = rows,
) {
  const { projectTagScope, lang, projectTags, projectGroupMode, setProjectGroupMode, machines } = useApp();
  const mobile = surface === 'mobile';
  const [filter, setFilter] = useState<string | null>(null);
  const [target, setTarget] = useState<SidebarPmRow | null>(null);
  useLayoutEffect(() => {
    setFilter(null);
    setTarget(null);
  }, [projectTagScope]);
  const names = useMemo(() => projectTagOptions(rows, projectTags), [rows, projectTags]);
  const hasMachines = useMemo(() => hasRemoteProjectMachines(rows, machines), [rows, machines]);
  const mode = !hasMachines && projectGroupMode === 'machine' ? 'status' : projectGroupMode;
  const hasTags = names.length > 0;
  const selected = hasTags && (filter === '' || names.some(name => name.toLowerCase() === filter))
    ? filter : null;
  useEffect(() => {
    if (selected === null) setFilter(null);
  }, [selected]);
  const filteredRows = useMemo(
    () => filterProjectsByTag(visibleRows, projectTags, selected),
    [visibleRows, projectTags, selected],
  );
  const controls = (
    <>
      {hasTags && (
        <select
          className={styles.filter}
          data-testid={`${surface}-tag-filter`}
          aria-label={t(lang, 'filterProjectTags')}
          title={t(lang, 'filterProjectTags')}
          value={selected === null ? 'all' : `tag:${selected}`}
          onChange={e => setFilter(e.target.value === 'all' ? null : e.target.value.slice(4))}
        >
          <option value="all">{t(lang, 'allProjectTags')}</option>
          {names.map(name => <option key={name} value={`tag:${name.toLowerCase()}`}>#{name}</option>)}
          <option value="tag:">{t(lang, 'untaggedProjects')}</option>
        </select>
      )}
      {(hasMachines || hasTags || mode === 'tag') && (
        <div
          role="radiogroup"
          aria-label={t(lang, 'projectGroupModeLabel')}
          data-testid={`${surface}-project-group-mode-toggle`}
          className={mobile ? styles.mobileSwitch : 'dudu-pm-group-switch'}
        >
          {modes.map(({ id, icon: Icon, label }) => {
            if (id === 'machine' && !hasMachines) return null;
            if (id === 'tag' && !hasTags && mode !== 'tag') return null;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={mode === id}
                data-testid={`${surface}-group-mode-${id}`}
                title={t(lang, `${label}Tip`)}
                aria-label={t(lang, `${label}Tip`)}
                className={mobile ? undefined : 'dudu-pm-group-switch-btn'}
                onClick={() => setProjectGroupMode(id)}
              >
                <Icon size={11.5} />
                {mobile && <span>{t(lang, label)}</span>}
              </button>
            );
          })}
        </div>
      )}
    </>
  );

  function editButton(row: SidebarPmRow) {
    if (!row.pm || row.unregistered) return null;
    const tags = projectTags.get(row.key) ?? [];
    const label = `${t(lang, 'editProjectTags')} · ${row.label}`;
    return (
      <button
        type="button"
        className={styles.edit}
        data-mobile={mobile}
        data-testid={`${surface}-edit-tags-${row.key}`}
        aria-label={label}
        title={tags.length ? `${label}\n${tags.join(', ')}` : label}
        onKeyDown={e => e.stopPropagation()}
        onClick={e => { e.stopPropagation(); setTarget(row); }}
      >
        <Tag size={mobile ? 14 : 12} />
        {tags.length > 0 && <span>{tags[0]}</span>}
        {tags.length > 1 && <span>+{tags.length - 1}</span>}
      </button>
    );
  }

  const editor = target && createPortal(
    <TagEditor key={JSON.stringify([projectTagScope, target.key])}
      row={target} names={names} onClose={() => setTarget(null)} mobile={mobile} />,
    document.body,
  );
  return { mode, controls, filteredRows, editor, editing: Boolean(target), editButton, edit: setTarget };
}

function TagEditor({ row, names, onClose, mobile }: {
  row: SidebarPmRow; names: string[]; onClose: () => void; mobile: boolean;
}) {
  const { lang, projectTags, updateProjectTags } = useApp();
  const keyboard = useMobileKeyboard(mobile);
  // The editor is portaled to body; don't let Tab activate another row behind it.
  useLayoutEffect(() => {
    const root = document.getElementById('root');
    if (!root || root.inert) return;
    root.inert = true;
    return () => { root.inert = false; };
  }, []);
  const [draft, setDraft] = useState(() => [...(projectTags.get(row.key) ?? [])]);
  const [input, setInput] = useState('');
  const [failed, setFailed] = useState(false);
  const pending = normalizeTags([...draft, ...input.split(/[,，]/)]);
  const suggestions = names.filter(name => !draft.some(tag => tag.toLowerCase() === name.toLowerCase()));

  function save() {
    try {
      updateProjectTags(row.key, pending);
      onClose();
    } catch {
      setFailed(true);
    }
  }

  const editor = (
    <ModalShell
      open onClose={onClose} testId="project-tags-editor" maxWidth={420}
      variant={mobile ? 'sheet' : 'modal'}
      className={mobile ? styles.sheet : undefined}
      title={`${t(lang, 'editProjectTags')} · ${row.label}${row.machine ? ` (${row.machine})` : ''}`}
      subtitle={t(lang, 'projectTagsHint')} closeLabel={t(lang, 'close')}
      footer={<>
        <Button variant="ghost" onClick={onClose}>{t(lang, 'cancel')}</Button>
        <Button variant="solid" onClick={save} data-testid="save-project-tags">{t(lang, 'saveProjectTags')}</Button>
      </>}
    >
      <div className={styles.chips}>
        {draft.map(tag => (
          <Button key={tag} pill active aria-label={t(lang, 'removeProjectTag', tag)}
            onClick={() => setDraft(draft.filter(name => name !== tag))}>
            <span>{tag}</span><X size={12} />
          </Button>
        ))}
      </div>
      <form className={styles.entry} onSubmit={e => {
        e.preventDefault();
        setDraft(pending);
        setInput('');
      }}>
        <Input
          autoFocus={!mobile} value={input} onChange={e => setInput(e.target.value)}
          aria-label={t(lang, 'projectTagInput')} placeholder={t(lang, 'projectTagInput')}
        />
        <Button type="submit" disabled={pending.length === draft.length}>{t(lang, 'addProjectTag')}</Button>
      </form>
      <div className={styles.chips}>
        {suggestions.map(name => (
          <Button key={name} pill onClick={() => setDraft([...draft, name])}><span>+ {name}</span></Button>
        ))}
      </div>
      {failed && <p role="alert">{t(lang, 'projectTagsError')}</p>}
    </ModalShell>
  );
  if (!mobile) return editor;
  return (
    <div style={{
      '--tags-keyboard-offset': `${keyboard.bottomOffset}px`,
      '--tags-keyboard-height': `${keyboard.fixedBottomInset}px`,
    } as CSSProperties}>
      {editor}
    </div>
  );
}

export function ProjectTagGroups({ rows, renderRow, settledCounts, mobile }: {
  rows: SidebarPmRow[]; renderRow: (row: SidebarPmRow) => ReactNode;
  settledCounts?: Map<string, number>; mobile?: boolean;
}) {
  const { lang, projectTags } = useApp();
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const groups = useMemo(
    () => groupProjectsByTag(rows, projectTags, settledCounts),
    [rows, projectTags, settledCounts],
  );
  return groups.map(group => {
    const key = group.label.toLowerCase();
    const expanded = !collapsed.includes(key);
    return (
      <div key={key} data-testid={`${mobile ? 'mobile' : 'sidebar'}-tag-group-${key}`}>
        <CollapsibleGroupHeader
          variant={mobile ? 'mobile' : 'threads'}
          title={group.label ? `#${group.label}` : t(lang, 'untaggedProjects')}
          count={group.rows.length}
          expanded={expanded}
          onToggle={() => setCollapsed(expanded ? [...collapsed, key] : collapsed.filter(k => k !== key))}
        />
        {expanded && group.rows.map(renderRow)}
      </div>
    );
  });
}
