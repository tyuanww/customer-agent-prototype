import { isRendererRole, type RendererRole } from '@shared/overlay-events';

export function isIntakePreview(location: Pick<Location, 'hostname' | 'search'>): boolean {
  return (location.hostname === '127.0.0.1' || location.hostname === 'localhost')
    && new URLSearchParams(location.search).get('preview') === 'intake';
}

export function readRoleFromLocation(search: string = window.location.search): RendererRole {
  const params = new URLSearchParams(search);
  const role = params.get('role');
  return isRendererRole(role) ? role : 'query';
}
