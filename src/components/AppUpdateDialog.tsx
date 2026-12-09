import React, { useEffect, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { AppLauncher } from '@capacitor/app-launcher';
import { Capacitor } from '@capacitor/core';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { supabase } from '@/lib/supabase';

type UpdateConfig = {
  minimum_version_code: number | null;
  latest_version_code: number | null;
  minimum_version: string | null;
  latest_version: string | null;
  store_url: string | null;
  title: string | null;
  message: string | null;
};

const parseVersion = (value: string): number[] =>
  value
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part.replace(/\D.*$/, ''), 10) || 0);

const isLowerVersion = (current: string, required: string | null): boolean => {
  if (!required) return false;
  const currentParts = parseVersion(current);
  const requiredParts = parseVersion(required);
  const length = Math.max(currentParts.length, requiredParts.length);

  for (let index = 0; index < length; index += 1) {
    const difference = (currentParts[index] || 0) - (requiredParts[index] || 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
};

const AppUpdateDialog: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState<UpdateConfig | null>(null);
  const [forceUpdate, setForceUpdate] = useState(false);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    let active = true;

    const checkForUpdate = async () => {
      try {
        const info = await CapacitorApp.getInfo();
        const platform = Capacitor.getPlatform();
        const { data, error } = await supabase
          .from('app_update_config')
          .select(
            'minimum_version_code, latest_version_code, minimum_version, latest_version, store_url, title, message'
          )
          .eq('platform', platform)
          .eq('is_active', true)
          .maybeSingle();

        if (!active || error || !data) return;

        const updateConfig = data as UpdateConfig;
        const currentBuild = Number.parseInt(info.build, 10) || 0;
        const forcedByBuild =
          updateConfig.minimum_version_code !== null &&
          currentBuild < updateConfig.minimum_version_code;
        const forcedByName = isLowerVersion(info.version, updateConfig.minimum_version);
        const availableByBuild =
          updateConfig.latest_version_code !== null &&
          currentBuild < updateConfig.latest_version_code;
        const availableByName = isLowerVersion(info.version, updateConfig.latest_version);
        const hasUpdate = forcedByBuild || forcedByName || availableByBuild || availableByName;

        if (hasUpdate) {
          setConfig(updateConfig);
          setForceUpdate(forcedByBuild || forcedByName);
          setOpen(true);
        }
      } catch (error) {
        console.warn('Could not check for app updates:', error);
      }
    };

    void checkForUpdate();
    return () => {
      active = false;
    };
  }, []);

  const openStore = async () => {
    const fallbackUrl =
      Capacitor.getPlatform() === 'android'
        ? 'https://play.google.com/store/apps/details?id=com.imeisafe.app'
        : 'https://apps.apple.com/';
    const url = config?.store_url || fallbackUrl;

    try {
      await AppLauncher.openUrl({ url });
    } catch (error) {
      console.warn('Could not open app store:', error);
      window.open(url, '_system');
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => {
      if (!forceUpdate) setOpen(nextOpen);
    }}>
      <AlertDialogContent className="border-2 border-orange-400 bg-white text-gray-900">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-orange-700">
            {config?.title || 'تحديث جديد متاح'}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-gray-600">
            {config?.message || 'يتوفر إصدار أحدث من التطبيق. قم بالتحديث للاستفادة من آخر التحسينات.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {!forceUpdate && (
            <AlertDialogCancel className="border-gray-300 bg-white text-gray-700">
              لاحقًا
            </AlertDialogCancel>
          )}
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault();
              void openStore();
            }}
            className="bg-orange-600 text-white hover:bg-orange-700"
          >
            تحديث الآن
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

export default AppUpdateDialog;
